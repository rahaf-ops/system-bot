const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_SUGGESTIONS_CONFIG = {
  enabled: true,
  channelId: null,
  pollChannelId: null,
  allowAnonymous: false,
  dmAuthorOnDecision: true,
  statuses: ['pending', 'review', 'approved', 'rejected']
};

class SuggestionsSystem {
  constructor(dbAdapter, managementSystem, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.logging = loggingSystem;
  }

  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.suggestions || {};
    return { ...structuredClone(DEFAULT_SUGGESTIONS_CONFIG), ...saved };
  }

  buildSuggestionPanel(guildId) {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`sug_create:${guildId}`)
        .setLabel('إرسال اقتراح')
        .setStyle(ButtonStyle.Primary)
    );
    return {
      content: 'شاركنا فكرتك لتطوير السيرفر عبر الضغط على الزر بالأسفل.',
      components: [row]
    };
  }

  async submitSuggestion(guild, authorId, { title, description, anonymous = null }) {
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return { ok: false, reason: 'DISABLED' };

    const isAnonymous = typeof anonymous === 'boolean' ? anonymous : Boolean(config.allowAnonymous);
    const suggestion = {
      id: `sug_${Date.now()}`,
      guildId: guild.id,
      authorId,
      anonymous: isAnonymous,
      title: title || 'اقتراح جديد',
      description,
      status: 'pending', // pending | review | approved | rejected
      upvotes: [],
      downvotes: [],
      adminComment: null,
      messageId: null,
      channelId: config.channelId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.db.saveSuggestion?.(guild.id, suggestion);

    if (config.channelId) {
      const ch = guild.channels.cache.get(config.channelId) || await guild.channels.fetch(config.channelId).catch(() => null);
      if (ch?.isTextBased()) {
        const msg = await ch.send(this._renderSuggestionMessage(suggestion)).catch(() => null);
        if (msg) {
          suggestion.messageId = msg.id;
          await this.db.saveSuggestion?.(guild.id, suggestion);
        }
      }
    }

    return { ok: true, suggestion };
  }

  _renderSuggestionMessage(suggestion) {
    const statusLabel = {
      pending: '⏳ قيد الانتظار',
      review: '🔍 قيد المراجعة',
      approved: '✅ مقبول',
      rejected: '❌ مرفوض'
    }[suggestion.status] || suggestion.status;

    const color = {
      pending: 0x3b82f6,
      review: 0xf59e0b,
      approved: 0x10b981,
      rejected: 0xef4444
    }[suggestion.status] || 0x3b82f6;

    const embed = new EmbedBuilder()
      .setColor(color)
      .setTitle(`💡 ${suggestion.title}`)
      .setDescription(suggestion.description)
      .addFields(
        { name: 'الحالة', value: statusLabel, inline: true },
        { name: 'المقترِح', value: suggestion.anonymous ? 'مجهول' : `<@${suggestion.authorId}>`, inline: true },
        { name: 'الأصوات', value: `👍 ${suggestion.upvotes.length} | 👎 ${suggestion.downvotes.length}`, inline: true }
      )
      .setFooter({ text: `ID: ${suggestion.id}` });

    if (suggestion.adminComment) {
      embed.addFields({ name: 'تعليق الإدارة', value: suggestion.adminComment });
    }

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`sug_up:${suggestion.id}`).setLabel('موافق').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`sug_down:${suggestion.id}`).setLabel('رافض').setStyle(ButtonStyle.Danger)
    );

    return { embeds: [embed], components: [row] };
  }

  async voteSuggestion(guildId, suggestionId, userId, voteType) {
    const sug = await this.db.getSuggestion?.(guildId, suggestionId);
    if (!sug) return null;

    sug.upvotes = sug.upvotes.filter((id) => id !== userId);
    sug.downvotes = sug.downvotes.filter((id) => id !== userId);

    if (voteType === 'up') sug.upvotes.push(userId);
    if (voteType === 'down') sug.downvotes.push(userId);

    sug.updatedAt = new Date().toISOString();
    await this.db.saveSuggestion?.(guildId, sug);
    return sug;
  }

  async decideSuggestion(guild, suggestionId, { status, comment = null, actorId = 'system' }) {
    const sug = await this.db.getSuggestion?.(guild.id, suggestionId);
    if (!sug) throw new Error('SUGGESTION_NOT_FOUND');

    sug.status = status; // 'review' | 'approved' | 'rejected'
    if (comment !== null) sug.adminComment = comment;
    sug.updatedAt = new Date().toISOString();

    await this.db.saveSuggestion?.(guild.id, sug);
    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: `SUGGESTION_${status.toUpperCase()}`,
      target: suggestionId,
      before: null,
      after: { comment }
    });

    const config = await this.getConfig(guild.id);
    if (config.dmAuthorOnDecision && (status === 'approved' || status === 'rejected')) {
      const user = await guild.client?.users?.fetch(sug.authorId).catch(() => null);
      if (user) {
        const label = status === 'approved' ? 'تم قبول' : 'تم رفض';
        await user.send(`${label} اقتراحك **${sug.title}**${comment ? `\nتعليق الإدارة: ${comment}` : ''}`).catch(() => null);
      }
    }

    if (sug.channelId && sug.messageId) {
      const ch = guild.channels.cache.get(sug.channelId);
      const msg = ch ? await ch.messages.fetch(sug.messageId).catch(() => null) : null;
      if (msg) await msg.edit(this._renderSuggestionMessage(sug)).catch(() => null);
    }

    return sug;
  }

  async getHistory(guildId, limit = 50) {
    const all = await this.db.getGuildSuggestions?.(guildId) || [];
    return all.slice(0, limit);
  }

  async getTopVoted(guildId, limit = 10) {
    const all = await this.db.getGuildSuggestions?.(guildId) || [];
    return [...all]
      .map((s) => ({ ...s, netScore: (s.upvotes?.length || 0) - (s.downvotes?.length || 0) }))
      .sort((a, b) => b.netScore - a.netScore)
      .slice(0, limit);
  }

  // ==================== Polls ====================
  async createPoll(guild, { question, options = [], durationMs = 3600000, anonymous = false, channelId = null, creatorId }) {
    const config = await this.getConfig(guild.id);
    const targetChannelId = channelId || config.pollChannelId || config.channelId;

    const poll = {
      id: `poll_${Date.now()}`,
      guildId: guild.id,
      channelId: targetChannelId,
      creatorId,
      question,
      options: options.slice(0, 10).map((label, idx) => ({ index: idx, label, votes: [] })),
      anonymous: Boolean(anonymous),
      endsAt: new Date(Date.now() + durationMs).toISOString(),
      status: 'active',
      messageId: null
    };

    await this.db.savePoll?.(guild.id, poll);

    const ch = targetChannelId ? guild.channels.cache.get(targetChannelId) : null;
    if (ch?.isTextBased()) {
      const rows = [];
      for (let i = 0; i < poll.options.length; i += 5) {
        const row = new ActionRowBuilder();
        for (const opt of poll.options.slice(i, i + 5)) {
          row.addComponents(
            new ButtonBuilder()
              .setCustomId(`poll_vote:${poll.id}:${opt.index}`)
              .setLabel(opt.label.slice(0, 80))
              .setStyle(ButtonStyle.Secondary)
          );
        }
        rows.push(row);
      }

      const embed = new EmbedBuilder()
        .setColor(0x8b5cf6)
        .setTitle(`📊 تصويت: ${poll.question}`)
        .setDescription(poll.options.map((o) => `• **${o.label}** — ${o.votes.length} صوت`).join('\n'))
        .setFooter({ text: poll.anonymous ? 'تصويت سري' : 'تصويت علني' });

      const msg = await ch.send({ embeds: [embed], components: rows }).catch(() => null);
      if (msg) {
        poll.messageId = msg.id;
        await this.db.savePoll?.(guild.id, poll);
      }
    }

    return poll;
  }

  async votePoll(guildId, pollId, userId, optionIndex) {
    const poll = await this.db.getPoll?.(guildId, pollId);
    if (!poll || poll.status !== 'active') return null;

    for (const opt of poll.options) {
      opt.votes = opt.votes.filter((id) => id !== userId);
    }
    const target = poll.options[optionIndex];
    if (!target) return null;
    target.votes.push(userId);

    await this.db.savePoll?.(guildId, poll);
    return poll;
  }

  async finishPoll(guild, pollId) {
    const poll = await this.db.getPoll?.(guild.id, pollId);
    if (!poll || poll.status === 'ended') return null;

    poll.status = 'ended';
    await this.db.savePoll?.(guild.id, poll);

    const ch = poll.channelId ? guild.channels.cache.get(poll.channelId) : null;
    if (ch?.isTextBased()) {
      const results = [...poll.options]
        .sort((a, b) => b.votes.length - a.votes.length)
        .map((o, idx) => `${idx + 1}. **${o.label}** — ${o.votes.length} صوت`)
        .join('\n');

      const embed = new EmbedBuilder()
        .setColor(0x10b981)
        .setTitle(`🏁 نتائج التصويت: ${poll.question}`)
        .setDescription(results || 'لا توجد أصوات.');

      await ch.send({ embeds: [embed] }).catch(() => null);
    }

    return poll;
  }
}

module.exports = { SuggestionsSystem, DEFAULT_SUGGESTIONS_CONFIG };
