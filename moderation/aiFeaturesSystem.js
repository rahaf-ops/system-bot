const DEFAULT_AI_CONFIG = {
  enabled: false, // اختياري — يفعّل كـ Add-on أو حسب الخطة
  provider: 'openai-compatible',
  model: 'gpt-4o-mini',
  privacy: {
    storePrompts: false,
    redactPII: true,
    allowUserContentTraining: false
  },
  budgets: {
    monthlyTokenLimit: 250000,
    monthlyUsdCap: 15,
    perUserDailyRequests: 25
  },
  features: {
    setupAssistant: true,
    announcementWriter: true,
    welcomeWriter: true,
    ticketSummarizer: true,
    threadSummarizer: true,
    reportClassifier: true,
    spamAssist: true,
    triviaGenerator: true,
    eventIdeas: true,
    naturalReports: true
  }
};

class AIFeaturesSystem {
  constructor(dbAdapter, managementSystem, subscriptionSystem = null, llmClient = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.subscriptions = subscriptionSystem;
    this.llm = llmClient; // دالة أو كائن { generate({ system, prompt, model, maxTokens }) }
  }

  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.aiFeatures || {};
    return {
      ...structuredClone(DEFAULT_AI_CONFIG),
      ...saved,
      privacy: { ...DEFAULT_AI_CONFIG.privacy, ...(saved.privacy || {}) },
      budgets: { ...DEFAULT_AI_CONFIG.budgets, ...(saved.budgets || {}) },
      features: { ...DEFAULT_AI_CONFIG.features, ...(saved.features || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.aiFeatures = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  // ==================== 1. الخصوصية، الاشتراك، والميزانية ====================
  redactSensitiveText(text = '', enabled = true) {
    if (!enabled) return String(text);
    return String(text)
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
      .replace(/\b\+?\d[\d\s\-().]{7,}\b/g, '[REDACTED_PHONE]')
      .replace(/(discord\.com\/api\/webhooks\/\d+\/[\w-]+|token\s*[:=]\s*[\w.-]+)/gi, '[REDACTED_SECRET]');
  }

  async _authorizeAndGuard(guildId, userId, featureKey, config) {
    if (!config.enabled) return { ok: false, reason: 'AI_DISABLED' };
    if (!config.features?.[featureKey]) return { ok: false, reason: 'FEATURE_DISABLED' };
    if (!this.llm?.generate) return { ok: false, reason: 'LLM_CLIENT_NOT_CONFIGURED' };

    if (this.subscriptions) {
      const allowed = await this.subscriptions.canUseSystem(guildId, 'aiFeatures').catch(() => true);
      if (!allowed) return { ok: false, reason: 'PLAN_OR_ADDON_REQUIRED' };
    }

    const usage = (await this.db.getAIUsage?.(guildId, userId)) || {
      monthTokens: 0,
      monthUsd: 0,
      userDailyRequests: 0
    };

    if (usage.monthTokens >= config.budgets.monthlyTokenLimit) {
      return { ok: false, reason: 'MONTHLY_TOKEN_LIMIT_REACHED' };
    }
    if (usage.monthUsd >= config.budgets.monthlyUsdCap) {
      return { ok: false, reason: 'MONTHLY_BUDGET_CAP_REACHED' };
    }
    if (usage.userDailyRequests >= config.budgets.perUserDailyRequests) {
      return { ok: false, reason: 'USER_DAILY_LIMIT_REACHED' };
    }

    return { ok: true };
  }

  async _runTask(guildId, userId, featureKey, systemPrompt, rawPrompt, { maxTokens = 600 } = {}) {
    const config = await this.getConfig(guildId);
    const guard = await this._authorizeAndGuard(guildId, userId, featureKey, config);
    if (!guard.ok) return guard;

    const sanitizedPrompt = this.redactSensitiveText(rawPrompt, config.privacy.redactPII);
    const res = await this.llm.generate({
      system: systemPrompt,
      prompt: sanitizedPrompt,
      model: config.model,
      maxTokens
    });

    const inputTokens = Number(res?.usage?.inputTokens || Math.ceil(sanitizedPrompt.length / 4));
    const outputTokens = Number(res?.usage?.outputTokens || Math.ceil((res?.text || '').length / 4));
    const totalTokens = inputTokens + outputTokens;
    const estimatedUsd = Number(((totalTokens / 1000) * 0.001).toFixed(5));

    await this.db.recordAIUsage?.(guildId, userId, {
      featureKey,
      tokens: totalTokens,
      estimatedUsd,
      prompt: config.privacy.storePrompts ? sanitizedPrompt : null,
      at: new Date().toISOString()
    });

    return {
      ok: true,
      featureKey,
      text: res?.text || '',
      usage: { inputTokens, outputTokens, totalTokens, estimatedUsd }
    };
  }

  // ==================== 2. المزايا العشر ====================
  answerSetupQuestion(guildId, userId, question, contextJson = '') {
    return this._runTask(
      guildId,
      userId,
      'setupAssistant',
      'أنت مساعد إداري متخصص في إعداد بوت Discord باسم Fofo. أجب بوضوح واختصار.',
      `السؤال: ${question}\nسياق الإعدادات: ${contextJson}`
    );
  }

  draftAnnouncement(guildId, userId, { topic, audience = 'الجميع', tone = 'احترافي' }) {
    return this._runTask(
      guildId,
      userId,
      'announcementWriter',
      'اكتب إعلاناً منسقاً لـ Discord باللغة العربية مع عناوين ونقاط واضحة.',
      `الموضوع: ${topic}\nالجمهور: ${audience}\nالنبرة: ${tone}`
    );
  }

  draftWelcomeMessage(guildId, userId, { serverName, style = 'ودود', includeRulesHint = true }) {
    return this._runTask(
      guildId,
      userId,
      'welcomeWriter',
      'صغ رسالة ترحيب لعضو جديد في Discord واستخدم المتغيرات {user} و {guild} عند الحاجة.',
      `السيرفر: ${serverName}\nالأسلوب: ${style}\nإشارة للقوانين: ${includeRulesHint ? 'نعم' : 'لا'}`
    );
  }

  summarizeTicket(guildId, userId, messages = []) {
    const transcript = messages.map((m) => `[${m.author || 'user'}]: ${m.content}`).join('\n');
    return this._runTask(
      guildId,
      userId,
      'ticketSummarizer',
      'لخص تذكرة الدعم التالية وحدد المشكلة الرئيسية والخطوة المقترحة.',
      transcript
    );
  }

  summarizeThread(guildId, userId, messages = []) {
    const transcript = messages.map((m) => `${m.author}: ${m.content}`).join('\n');
    return this._runTask(
      guildId,
      userId,
      'threadSummarizer',
      'لخص النقاش الطويل في نقاط مختصرة وأبرز القرارات.',
      transcript
    );
  }

  classifyReport(guildId, userId, reportText) {
    return this._runTask(
      guildId,
      userId,
      'reportClassifier',
      'صنف البلاغ إلى فئة (spam, harassment, rule_violation, bug, other) ومستوى خطورة (low, medium, high) بصيغة JSON مختصرة.',
      reportText,
      { maxTokens: 200 }
    );
  }

  detectSpamAssist(guildId, userId, samples = []) {
    return this._runTask(
      guildId,
      userId,
      'spamAssist',
      'قيّم احتمالية كون الرسائل سبام أو احتيال مع ذكر السبب باختصار.',
      samples.join('\n---\n'),
      { maxTokens: 250 }
    );
  }

  generateTriviaQuestions(guildId, userId, { topic, count = 5, difficulty = 'متوسط' }) {
    return this._runTask(
      guildId,
      userId,
      'triviaGenerator',
      'أنشئ أسئلة مسابقات متعددة الخيارات مع الإجابة الصحيحة لكل سؤال.',
      `الموضوع: ${topic}\nالعدد: ${count}\nالصعوبة: ${difficulty}`
    );
  }

  suggestEvents(guildId, userId, { serverType = 'مجتمعي', memberCount = 500 }) {
    return this._runTask(
      guildId,
      userId,
      'eventIdeas',
      'اقترح أفكار فعاليات عملية قابلة للتنفيذ داخل Discord مع مدة كل فعالية.',
      `نوع السيرفر: ${serverType}\nعدد الأعضاء: ${memberCount}`
    );
  }

  writeNaturalActivityReport(guildId, userId, snapshotJson) {
    return this._runTask(
      guildId,
      userId,
      'naturalReports',
      'حوّل بيانات إحصائيات السيرفر إلى تقرير إداري سلس بلغة طبيعية مع توصية واحدة.',
      typeof snapshotJson === 'string' ? snapshotJson : JSON.stringify(snapshotJson)
    );
  }
}

module.exports = { AIFeaturesSystem, DEFAULT_AI_CONFIG };
