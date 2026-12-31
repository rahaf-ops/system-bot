const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_CUSTOMER_SUPPORT_CONFIG = {
  enabled: true,
  categories: ['issue', 'setup_help', 'feature_request', 'bug_report'],
  statuses: ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'],
  serviceStatus: {
    overall: 'operational', // operational | degraded | maintenance | outage
    components: {
      botGateway: 'operational',
      dashboardApi: 'operational',
      database: 'operational',
      aiAddon: 'operational'
    },
    maintenanceNotices: [] // [{ id, title, message, startsAt, endsAt, active }]
  },
  knowledgeBase: [
    // { id, systemKey, title, summary, videoUrl, updatedAt }
  ],
  changelog: [
    // { id, version, title, notes, publishedAt }
  ]
};

class CustomerSupportSystem {
  constructor(dbAdapter, managementSystem, subscriptionSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.subscriptions = subscriptionSystem;
  }

  async getConfig() {
    const saved = (await this.db.getCustomerSupportConfig?.()) || {};
    return {
      ...structuredClone(DEFAULT_CUSTOMER_SUPPORT_CONFIG),
      ...saved,
      serviceStatus: {
        ...structuredClone(DEFAULT_CUSTOMER_SUPPORT_CONFIG.serviceStatus),
        ...(saved.serviceStatus || {}),
        components: {
          ...DEFAULT_CUSTOMER_SUPPORT_CONFIG.serviceStatus.components,
          ...(saved.serviceStatus?.components || {})
        },
        maintenanceNotices: saved.serviceStatus?.maintenanceNotices || []
      },
      knowledgeBase: saved.knowledgeBase || [],
      changelog: saved.changelog || []
    };
  }

  async saveConfig(nextConfig) {
    return this.db.saveCustomerSupportConfig?.(nextConfig);
  }

  // ==================== 1. Support Center & Tickets ====================
  buildSupportCenterPanel() {
    const embed = new EmbedBuilder()
      .setColor(0x0ea5e9)
      .setTitle('🛟 مركز دعم عملاء Fofo (Support Center)')
      .setDescription('مخصص لأصحاب السيرفرات المشتركين — اختر نوع الطلب لفتح تذكرة دعم خاصة بالمنتج.');

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('csup_open:issue').setLabel('بلاغ مشكلة').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('csup_open:setup_help').setLabel('مساعدة بالإعداد').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('csup_open:feature_request').setLabel('طلب ميزة').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('csup_open:bug_report').setLabel('Bug Report').setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [row] };
  }

  async createTicket(customerId, { guildId = null, category = 'issue', subject, description, priority = 'normal' }) {
    const cfg = await this.getConfig();
    if (!cfg.enabled) return { ok: false, reason: 'SUPPORT_DISABLED' };

    const validCategory = cfg.categories.includes(category) ? category : 'issue';
    const sub = guildId && this.subscriptions
      ? await this.subscriptions.getGuildSubscription(guildId).catch(() => null)
      : null;

    const ticket = {
      id: `ctkt_${Date.now()}`,
      customerId,
      guildId,
      planId: sub?.planId || 'free',
      category: validCategory, // issue | setup_help | feature_request | bug_report
      priority, // low | normal | high | urgent
      subject,
      description,
      status: 'open', // open | in_progress | waiting_customer | resolved | closed
      assignedAgentId: null,
      messages: [
        {
          id: `cmsg_${Date.now()}`,
          senderId: customerId,
          role: 'customer',
          body: description,
          at: new Date().toISOString()
        }
      ],
      rating: null, // { score: 1..5, feedback, ratedAt }
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.db.saveCustomerSupportTicket?.(ticket);
    return { ok: true, ticket };
  }

  async replyTicket(ticketId, senderId, role, body) {
    const ticket = await this.db.getCustomerSupportTicket?.(ticketId);
    if (!ticket) throw new Error('SUPPORT_TICKET_NOT_FOUND');

    ticket.messages.push({
      id: `cmsg_${Date.now()}`,
      senderId,
      role, // 'customer' | 'agent'
      body,
      at: new Date().toISOString()
    });
    ticket.status = role === 'agent' ? 'waiting_customer' : 'in_progress';
    ticket.updatedAt = new Date().toISOString();

    await this.db.saveCustomerSupportTicket?.(ticket);
    return ticket;
  }

  async updateTicketStatus(ticketId, status, actorId = 'agent') {
    const cfg = await this.getConfig();
    if (!cfg.statuses.includes(status)) throw new Error('INVALID_STATUS');

    const ticket = await this.db.getCustomerSupportTicket?.(ticketId);
    if (!ticket) throw new Error('SUPPORT_TICKET_NOT_FOUND');

    ticket.status = status;
    ticket.updatedAt = new Date().toISOString();
    await this.db.saveCustomerSupportTicket?.(ticket);

    await this.db.recordBillingAudit?.({
      id: `baud_${Date.now()}`,
      actorId,
      action: 'CUSTOMER_SUPPORT_STATUS',
      target: ticketId,
      details: { status },
      at: new Date().toISOString()
    });
    return ticket;
  }

  async rateTicket(ticketId, customerId, score, feedback = '') {
    const ticket = await this.db.getCustomerSupportTicket?.(ticketId);
    if (!ticket) throw new Error('SUPPORT_TICKET_NOT_FOUND');
    if (ticket.customerId !== customerId) throw new Error('NOT_TICKET_OWNER');

    ticket.rating = {
      score: Math.max(1, Math.min(5, Number(score))),
      feedback: String(feedback || '').slice(0, 500),
      ratedAt: new Date().toISOString()
    };
    ticket.updatedAt = new Date().toISOString();
    await this.db.saveCustomerSupportTicket?.(ticket);
    return ticket.rating;
  }

  async listCustomerTickets(customerId) {
    return (await this.db.getCustomerSupportTicketsByUser?.(customerId)) || [];
  }

  // ==================== 2. Knowledge Base & Changelog ====================
  async upsertKnowledgeArticle({ id = null, systemKey, title, summary, videoUrl = null }, actorId = 'owner') {
    const cfg = await this.getConfig();
    const articleId = id || `kb_${Date.now()}`;
    const entry = {
      id: articleId,
      systemKey,
      title,
      summary,
      videoUrl,
      updatedAt: new Date().toISOString()
    };

    const idx = cfg.knowledgeBase.findIndex((a) => a.id === articleId);
    if (idx >= 0) cfg.knowledgeBase[idx] = entry;
    else cfg.knowledgeBase.push(entry);

    await this.saveConfig(cfg);
    await this.db.recordBillingAudit?.({
      id: `baud_${Date.now()}`,
      actorId,
      action: 'KB_UPSERT',
      target: articleId,
      details: { systemKey, title },
      at: new Date().toISOString()
    });
    return entry;
  }

  async searchKnowledgeBase(query = '') {
    const cfg = await this.getConfig();
    const q = String(query || '').trim().toLowerCase();
    if (!q) return cfg.knowledgeBase;
    return cfg.knowledgeBase.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.summary.toLowerCase().includes(q) ||
        String(a.systemKey || '').toLowerCase().includes(q)
    );
  }

  async addChangelogEntry({ version, title, notes = [] }, actorId = 'owner') {
    const cfg = await this.getConfig();
    const entry = {
      id: `chg_${Date.now()}`,
      version,
      title,
      notes: Array.isArray(notes) ? notes : [String(notes)],
      publishedAt: new Date().toISOString()
    };
    cfg.changelog.unshift(entry);
    await this.saveConfig(cfg);
    return entry;
  }

  // ==================== 3. Status Page & Maintenance Notices ====================
  async updateServiceStatus({ overall = null, components = {} }, actorId = 'owner') {
    const cfg = await this.getConfig();
    if (overall) cfg.serviceStatus.overall = overall;
    cfg.serviceStatus.components = {
      ...cfg.serviceStatus.components,
      ...components
    };
    await this.saveConfig(cfg);
    await this.db.recordBillingAudit?.({
      id: `baud_${Date.now()}`,
      actorId,
      action: 'STATUS_PAGE_UPDATE',
      target: 'platform',
      details: cfg.serviceStatus,
      at: new Date().toISOString()
    });
    return cfg.serviceStatus;
  }

  async publishMaintenanceNotice(client, { title, message, startsAt, endsAt, broadcastCustomers = false }, actorId = 'owner') {
    const cfg = await this.getConfig();
    const notice = {
      id: `mnt_${Date.now()}`,
      title,
      message,
      startsAt: new Date(startsAt).toISOString(),
      endsAt: new Date(endsAt).toISOString(),
      active: true
    };
    cfg.serviceStatus.maintenanceNotices.unshift(notice);
    cfg.serviceStatus.overall = 'maintenance';
    await this.saveConfig(cfg);

    let delivered = 0;
    if (broadcastCustomers && this.subscriptions) {
      const res = await this.subscriptions.broadcastToCustomers(client, {
        title: `🛠️ إشعار صيانة: ${title}`,
        message: `${message}\nمن: ${notice.startsAt}\nإلى: ${notice.endsAt}`,
        type: 'maintenance',
        actorId
      });
      delivered = res.delivered || 0;
    }

    return { notice, delivered };
  }

  async getStatusPageSnapshot() {
    const cfg = await this.getConfig();
    return {
      ...cfg.serviceStatus,
      activeMaintenance: cfg.serviceStatus.maintenanceNotices.filter((n) => n.active)
    };
  }
}

module.exports = { CustomerSupportSystem, DEFAULT_CUSTOMER_SUPPORT_CONFIG };
