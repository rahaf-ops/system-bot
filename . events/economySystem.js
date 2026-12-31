const DEFAULT_ECONOMY_CONFIG = {
  enabled: true,
  currencyName: 'Coin',
  currencySymbol: '🪙',
  startingBalance: 0,
  rewards: {
    daily: 250,
    weekly: 1200,
    monthly: 5000,
    activityBonus: 50,
    eventBonus: 200
  },
  transferFeePercent: 0,
  shopItems: [
    // { id, name, type: 'role' | 'color' | 'title' | 'perk', price, roleId, meta, stock }
  ],
  quests: {
    daily: [],  // [{ id, title, target, reward }]
    weekly: []  // [{ id, title, target, reward }]
  }
};

class EconomySystem {
  constructor(dbAdapter, managementSystem, rolesSystem = null, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.roles = rolesSystem;
    this.logging = loggingSystem;
  }

  // ==================== 1. الإعدادات والرصيد ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.economy || {};
    return {
      ...structuredClone(DEFAULT_ECONOMY_CONFIG),
      ...saved,
      rewards: { ...DEFAULT_ECONOMY_CONFIG.rewards, ...(saved.rewards || {}) },
      quests: {
        daily: saved.quests?.daily || [],
        weekly: saved.quests?.weekly || []
      },
      shopItems: saved.shopItems || []
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.economy = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  async getAccount(guildId, userId) {
    const config = await this.getConfig(guildId);
    const saved = await this.db.getEconomyAccount?.(guildId, userId);
    return {
      userId,
      wallet: saved?.wallet ?? config.startingBalance,
      bank: saved?.bank ?? 0,
      title: saved?.title || null,
      color: saved?.color || null,
      perks: saved?.perks || [],
      inventory: saved?.inventory || [], // [{ itemId, name, type, boughtAt }]
      lastDaily: saved?.lastDaily || 0,
      lastWeekly: saved?.lastWeekly || 0,
      lastMonthly: saved?.lastMonthly || 0,
      questProgress: saved?.questProgress || {}
    };
  }

  async _logTx(guildId, payload) {
    const tx = { ...payload, createdAt: new Date().toISOString() };
    await this.db.insertEconomyTransaction?.(guildId, tx);
    if (this.logging) {
      await this.logging.logEconomy(guildId ? { id: guildId } : null, {
        userId: payload.toUserId || payload.fromUserId,
        details: `${payload.type}: ${payload.amount} (${payload.reason || ''})`
      }).catch(() => null);
    }
    return tx;
  }

  // ==================== 2. المكافآت، البنك، والتحويل ====================
  async claimPeriodicReward(guildId, userId, period = 'daily') {
    const config = await this.getConfig(guildId);
    if (!config.enabled) return { ok: false, reason: 'ECONOMY_DISABLED' };

    const account = await this.getAccount(guildId, userId);
    const now = Date.now();
    const map = {
      daily: { field: 'lastDaily', cooldown: 86400000, amount: config.rewards.daily },
      weekly: { field: 'lastWeekly', cooldown: 7 * 86400000, amount: config.rewards.weekly },
      monthly: { field: 'lastMonthly', cooldown: 30 * 86400000, amount: config.rewards.monthly }
    };
    const cfg = map[period];
    if (!cfg) throw new Error('INVALID_PERIOD');

    const elapsed = now - (account[cfg.field] || 0);
    if (elapsed < cfg.cooldown) {
      return { ok: false, reason: 'COOLDOWN', remainingMs: cfg.cooldown - elapsed };
    }

    account.wallet += cfg.amount;
    account[cfg.field] = now;
    await this.db.saveEconomyAccount?.(guildId, userId, account);
    await this._logTx(guildId, { type: `REWARD_${period.toUpperCase()}`, toUserId: userId, amount: cfg.amount });

    return { ok: true, amount: cfg.amount, wallet: account.wallet };
  }

  async bankOperation(guildId, userId, action, amount) {
    if (amount <= 0) return { ok: false, reason: 'INVALID_AMOUNT' };
    const account = await this.getAccount(guildId, userId);

    if (action === 'deposit') {
      if (account.wallet < amount) return { ok: false, reason: 'INSUFFICIENT_WALLET' };
      account.wallet -= amount;
      account.bank += amount;
    } else if (action === 'withdraw') {
      if (account.bank < amount) return { ok: false, reason: 'INSUFFICIENT_BANK' };
      account.bank -= amount;
      account.wallet += amount;
    } else {
      throw new Error('INVALID_BANK_ACTION');
    }

    await this.db.saveEconomyAccount?.(guildId, userId, account);
    await this._logTx(guildId, { type: `BANK_${action.toUpperCase()}`, fromUserId: userId, amount });
    return { ok: true, wallet: account.wallet, bank: account.bank };
  }

  async transferMoney(guildId, fromUserId, toUserId, amount) {
    const config = await this.getConfig(guildId);
    if (!config.enabled) return { ok: false, reason: 'ECONOMY_DISABLED' };
    if (amount <= 0 || fromUserId === toUserId) return { ok: false, reason: 'INVALID_TRANSFER' };

    const sender = await this.getAccount(guildId, fromUserId);
    if (sender.wallet < amount) return { ok: false, reason: 'INSUFFICIENT_FUNDS' };

    const fee = Math.floor((amount * (config.transferFeePercent || 0)) / 100);
    const netAmount = amount - fee;

    const receiver = await this.getAccount(guildId, toUserId);
    sender.wallet -= amount;
    receiver.wallet += netAmount;

    await this.db.saveEconomyAccount?.(guildId, fromUserId, sender);
    await this.db.saveEconomyAccount?.(guildId, toUserId, receiver);
    await this._logTx(guildId, { type: 'TRANSFER', fromUserId, toUserId, amount: netAmount, fee });

    return { ok: true, sent: netAmount, fee };
  }

  // ==================== 3. المتجر، المخزون، والمهام ====================
  async setItemPrice(guildId, itemId, newPrice, actorId) {
    const config = await this.getConfig(guildId);
    const item = config.shopItems.find((i) => i.id === itemId);
    if (!item) throw new Error('ITEM_NOT_FOUND');
    const prev = item.price;
    item.price = Math.max(0, Number(newPrice));
    await this.saveConfig(guildId, config);
    await this.management.recordAudit({ guildId, actorId, action: 'SHOP_PRICE_UPDATE', target: itemId, before: prev, after: item.price });
    return item;
  }

  async buyItem(guild, userId, itemId) {
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return { ok: false, reason: 'ECONOMY_DISABLED' };

    const item = config.shopItems.find((i) => i.id === itemId);
    if (!item) return { ok: false, reason: 'ITEM_NOT_FOUND' };
    if (typeof item.stock === 'number' && item.stock <= 0) return { ok: false, reason: 'OUT_OF_STOCK' };

    const account = await this.getAccount(guild.id, userId);
    if (account.wallet < item.price) return { ok: false, reason: 'INSUFFICIENT_FUNDS' };

    account.wallet -= item.price;
    account.inventory.push({ itemId: item.id, name: item.name, type: item.type, boughtAt: new Date().toISOString() });

    if (item.type === 'title') account.title = item.meta?.title || item.name;
    if (item.type === 'color') account.color = item.meta?.color || null;
    if (item.type === 'perk' && item.meta?.perkKey) account.perks.push(item.meta.perkKey);
    if (item.type === 'role' && item.roleId && this.roles) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member) await this.roles.grantRole(member, item.roleId, { actorId: 'system', reason: `Shop: ${item.name}` }).catch(() => null);
    }

    if (typeof item.stock === 'number') {
      item.stock -= 1;
      await this.saveConfig(guild.id, config);
    }

    await this.db.saveEconomyAccount?.(guild.id, userId, account);
    await this._logTx(guild.id, { type: 'SHOP_BUY', fromUserId: userId, amount: item.price, reason: item.name });
    return { ok: true, item, wallet: account.wallet };
  }

  async updateQuestProgress(guildId, userId, questId, delta = 1) {
    const config = await this.getConfig(guildId);
    const allQuests = [...(config.quests.daily || []), ...(config.quests.weekly || [])];
    const quest = allQuests.find((q) => q.id === questId);
    if (!quest) return null;

    const account = await this.getAccount(guildId, userId);
    const current = (account.questProgress[questId] || 0) + delta;
    account.questProgress[questId] = current;

    let completedReward = 0;
    if (current >= quest.target && !account.questProgress[`claimed_${questId}`]) {
      account.questProgress[`claimed_${questId}`] = true;
      account.wallet += quest.reward;
      completedReward = quest.reward;
      await this._logTx(guildId, { type: 'QUEST_REWARD', toUserId: userId, amount: quest.reward, reason: quest.title });
    }

    await this.db.saveEconomyAccount?.(guildId, userId, account);
    return { progress: current, completedReward };
  }

  // ==================== 4. مكافآت النشاط والفعاليات، المنح، والترتيب ====================
  async grantActivityOrEventReward(guildId, userId, source = 'activity', customAmount = null) {
    const config = await this.getConfig(guildId);
    if (!config.enabled) return null;
    const amount = customAmount ?? (source === 'event' ? config.rewards.eventBonus : config.rewards.activityBonus);
    return this.adminGrant(guildId, userId, amount, 'system', `${source} reward`);
  }

  async adminGrant(guildId, userId, amount, adminId, reason = 'Admin grant') {
    const account = await this.getAccount(guildId, userId);
    account.wallet += Number(amount);
    await this.db.saveEconomyAccount?.(guildId, userId, account);
    await this._logTx(guildId, { type: 'ADMIN_GRANT', fromUserId: adminId, toUserId: userId, amount, reason });
    return account;
  }

  async getTransactions(guildId, userId = null, limit = 30) {
    return this.db.getEconomyTransactions?.(guildId, userId, limit) || [];
  }

  async getRichestLeaderboard(guildId, limit = 10) {
    const accounts = await this.db.getAllEconomyAccounts?.(guildId) || [];
    return [...accounts]
      .map((a) => ({
        userId: a.userId,
        wallet: a.wallet || 0,
        bank: a.bank || 0,
        netWorth: (a.wallet || 0) + (a.bank || 0)
      }))
      .sort((a, b) => b.netWorth - a.netWorth)
      .slice(0, limit)
      .map((item, idx) => ({ rank: idx + 1, ...item }));
  }
}

module.exports = { EconomySystem, DEFAULT_ECONOMY_CONFIG };
