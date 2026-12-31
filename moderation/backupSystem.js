const DEFAULT_BACKUP_CONFIG = {
  enabled: true,
  autoBackupEnabled: false,
  intervalHours: 24,
  maxBackupsPerGuild: 25,
  includeChannels: true,
  includeRoles: true,
  includePermissions: true,
  includeBotConfig: true,
  includeGuildMeta: true
};

class BackupSystem {
  constructor(dbAdapter, managementSystem, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.logging = loggingSystem;
  }

  // ==================== 1. الإعدادات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.backup || {};
    return {
      ...structuredClone(DEFAULT_BACKUP_CONFIG),
      ...saved
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.backup = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  // ==================== 2. إنشاء النسخ الاحتياطية (يدوي / تلقائي) ====================
  async createBackup(guild, { type = 'manual', createdBy = 'system', label = null, overrideConfig = null } = {}) {
    const config = overrideConfig || (await this.getConfig(guild.id));
    if (!config.enabled) return { ok: false, reason: 'BACKUP_DISABLED' };

    const roles = config.includeRoles
      ? [...guild.roles.cache.values()]
          .filter((r) => !r.managed)
          .sort((a, b) => a.position - b.position)
          .map((r) => ({
            id: r.id,
            name: r.name,
            color: r.color,
            hoist: r.hoist,
            position: r.position,
            mentionable: r.mentionable,
            permissions: config.includePermissions ? r.permissions.bitfield.toString() : null
          }))
      : [];

    const channels = config.includeChannels
      ? [...guild.channels.cache.values()]
          .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
          .map((ch) => ({
            id: ch.id,
            name: ch.name,
            type: ch.type,
            parentId: ch.parentId || null,
            position: ch.rawPosition ?? 0,
            topic: ch.topic || null,
            nsfw: Boolean(ch.nsfw),
            rateLimitPerUser: ch.rateLimitPerUser ?? 0,
            permissionOverwrites: config.includePermissions
              ? [...(ch.permissionOverwrites?.cache?.values() || [])].map((ow) => ({
                  id: ow.id,
                  type: ow.type,
                  allow: ow.allow.bitfield.toString(),
                  deny: ow.deny.bitfield.toString()
                }))
              : []
          }))
      : [];

    const botConfig = config.includeBotConfig
      ? structuredClone(await this.management.getConfig(guild.id))
      : null;

    const guildMeta = config.includeGuildMeta
      ? {
          id: guild.id,
          name: guild.name,
          verificationLevel: guild.verificationLevel,
          defaultMessageNotifications: guild.defaultMessageNotifications,
          explicitContentFilter: guild.explicitContentFilter,
          afkChannelId: guild.afkChannelId || null,
          afkTimeout: guild.afkTimeout || 0
        }
      : null;

    const backup = {
      id: `bkp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      guildId: guild.id,
      type, // 'manual' | 'auto' | 'scheduled'
      label: label || `${type}-${new Date().toISOString().slice(0, 10)}`,
      createdBy,
      createdAt: new Date().toISOString(),
      data: {
        guildMeta,
        roles,
        channels,
        botConfig
      },
      summary: {
        rolesCount: roles.length,
        channelsCount: channels.length,
        hasBotConfig: Boolean(botConfig)
      }
    };

    await this.db.saveBackup?.(guild.id, backup);
    await this._trimOldBackups(guild.id, config.maxBackupsPerGuild);

    await this.management.recordAudit({
      guildId: guild.id,
      actorId: createdBy,
      action: `BACKUP_CREATE_${type.toUpperCase()}`,
      target: backup.id,
      before: null,
      after: backup.summary
    });

    if (this.logging) {
      await this.logging.log(guild, 'adminActions', {
        executorId: createdBy,
        details: `إنشاء نسخة احتياطية \`${backup.id}\` (${type}) — رتب: ${roles.length}، قنوات: ${channels.length}`
      }).catch(() => null);
    }

    return { ok: true, backup };
  }

  async _trimOldBackups(guildId, maxBackups = 25) {
    const list = await this.listBackups(guildId);
    if (list.length <= maxBackups) return;
    const toDelete = list.slice(maxBackups);
    for (const item of toDelete) {
      await this.db.deleteBackup?.(guildId, item.id).catch(() => null);
    }
  }

  // ==================== 3. الجدولة والتشغيل التلقائي ====================
  async scheduleBackup(guildId, { runAt, intervalHours = null, label = null, createdBy = 'system' }) {
    const job = {
      id: `bkp_job_${Date.now()}`,
      guildId,
      label,
      createdBy,
      runAt: new Date(runAt).toISOString(),
      intervalHours: intervalHours ? Number(intervalHours) : null,
      status: 'scheduled' // scheduled | done | cancelled
    };
    await this.db.saveBackupSchedule?.(guildId, job);
    return job;
  }

  async runScheduler(client, now = Date.now()) {
    // 1. نسخ تلقائية دورية حسب إعدادات السيرفر
    for (const guild of client.guilds.cache.values()) {
      const config = await this.getConfig(guild.id).catch(() => null);
      if (!config?.enabled || !config?.autoBackupEnabled) continue;

      const list = await this.listBackups(guild.id);
      const lastAuto = list.find((b) => b.type === 'auto');
      const intervalMs = Math.max(1, Number(config.intervalHours || 24)) * 3600000;
      const lastMs = lastAuto ? new Date(lastAuto.createdAt).getTime() : 0;

      if (!lastMs || now - lastMs >= intervalMs) {
        await this.createBackup(guild, { type: 'auto', createdBy: 'scheduler' }).catch(() => null);
      }
    }

    // 2. مهام مجدولة صريحة
    const dueJobs = (await this.db.getDueBackupSchedules?.(now)) || [];
    for (const job of dueJobs) {
      const guild = client.guilds.cache.get(job.guildId);
      if (!guild) continue;

      await this.createBackup(guild, {
        type: 'scheduled',
        createdBy: job.createdBy || 'scheduler',
        label: job.label
      }).catch(() => null);

      if (job.intervalHours) {
        job.runAt = new Date(now + Number(job.intervalHours) * 3600000).toISOString();
      } else {
        job.status = 'done';
      }
      await this.db.saveBackupSchedule?.(job.guildId, job);
    }
  }

  // ==================== 4. الاستعراض والمقارنة ====================
  async listBackups(guildId, limit = 50) {
    const list = (await this.db.getGuildBackups?.(guildId)) || [];
    return [...list]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, limit);
  }

  async getBackup(guildId, backupId) {
    return (await this.db.getBackup?.(guildId, backupId)) || null;
  }

  async compareBackups(guildId, backupIdA, backupIdB) {
    const a = await this.getBackup(guildId, backupIdA);
    const b = await this.getBackup(guildId, backupIdB);
    if (!a || !b) throw new Error('BACKUP_NOT_FOUND');

    const rolesA = new Map((a.data?.roles || []).map((r) => [r.id, r]));
    const rolesB = new Map((b.data?.roles || []).map((r) => [r.id, r]));

    const rolesAdded = [...rolesB.keys()].filter((id) => !rolesA.has(id)).map((id) => rolesB.get(id).name);
    const rolesRemoved = [...rolesA.keys()].filter((id) => !rolesB.has(id)).map((id) => rolesA.get(id).name);
    const rolesChanged = [...rolesA.keys()]
      .filter((id) => rolesB.has(id) && JSON.stringify(rolesA.get(id)) !== JSON.stringify(rolesB.get(id)))
      .map((id) => rolesB.get(id).name);

    const chA = new Map((a.data?.channels || []).map((c) => [c.id, c]));
    const chB = new Map((b.data?.channels || []).map((c) => [c.id, c]));

    const channelsAdded = [...chB.keys()].filter((id) => !chA.has(id)).map((id) => chB.get(id).name);
    const channelsRemoved = [...chA.keys()].filter((id) => !chB.has(id)).map((id) => chA.get(id).name);
    const channelsChanged = [...chA.keys()]
      .filter((id) => chB.has(id) && JSON.stringify(chA.get(id)) !== JSON.stringify(chB.get(id)))
      .map((id) => chB.get(id).name);

    const botConfigChanged =
      JSON.stringify(a.data?.botConfig || null) !== JSON.stringify(b.data?.botConfig || null);

    const guildMetaDiff = {};
    const metaA = a.data?.guildMeta || {};
    const metaB = b.data?.guildMeta || {};
    for (const key of new Set([...Object.keys(metaA), ...Object.keys(metaB)])) {
      if (metaA[key] !== metaB[key]) {
        guildMetaDiff[key] = { from: metaA[key] ?? null, to: metaB[key] ?? null };
      }
    }

    return {
      from: a.id,
      to: b.id,
      roles: { added: rolesAdded, removed: rolesRemoved, changed: rolesChanged },
      channels: { added: channelsAdded, removed: channelsRemoved, changed: channelsChanged },
      botConfigChanged,
      guildMetaDiff
    };
  }

  // ==================== 5. الاستعادة وسجل العمليات ====================
  async restoreBackup(
    guild,
    backupId,
    {
      actorId = 'system',
      restoreBotConfig = true,
      restoreGuildMeta = true,
      restoreRoles = false,
      restoreChannels = false,
      restorePermissions = false
    } = {}
  ) {
    const backup = await this.getBackup(guild.id, backupId);
    if (!backup) throw new Error('BACKUP_NOT_FOUND');

    const report = {
      botConfigRestored: false,
      guildMetaRestored: false,
      rolesUpdated: 0,
      channelsUpdated: 0,
      permissionsUpdated: 0,
      errors: []
    };

    if (restoreBotConfig && backup.data?.botConfig) {
      await this.management.saveConfig(guild.id, backup.data.botConfig);
      report.botConfigRestored = true;
    }

    if (restoreGuildMeta && backup.data?.guildMeta) {
      const m = backup.data.guildMeta;
      await guild
        .edit({
          name: m.name,
          verificationLevel: m.verificationLevel,
          defaultMessageNotifications: m.defaultMessageNotifications,
          explicitContentFilter: m.explicitContentFilter,
          afkChannel: m.afkChannelId || null,
          afkTimeout: m.afkTimeout || undefined
        })
        .then(() => {
          report.guildMetaRestored = true;
        })
        .catch((err) => report.errors.push(`GUILD_META: ${err.message}`));
    }

    if (restoreRoles && Array.isArray(backup.data?.roles)) {
      for (const r of backup.data.roles) {
        const existing = guild.roles.cache.get(r.id);
        if (!existing) continue;
        await existing
          .edit({
            name: r.name,
            color: r.color,
            hoist: r.hoist,
            mentionable: r.mentionable,
            permissions: restorePermissions && r.permissions ? BigInt(r.permissions) : undefined
          })
          .then(() => {
            report.rolesUpdated += 1;
            if (restorePermissions && r.permissions) report.permissionsUpdated += 1;
          })
          .catch((err) => report.errors.push(`ROLE_${r.id}: ${err.message}`));
      }
    }

    if (restoreChannels && Array.isArray(backup.data?.channels)) {
      for (const c of backup.data.channels) {
        const existing = guild.channels.cache.get(c.id);
        if (!existing) continue;
        const overwrites =
          restorePermissions && Array.isArray(c.permissionOverwrites)
            ? c.permissionOverwrites.map((ow) => ({
                id: ow.id,
                type: ow.type,
                allow: BigInt(ow.allow),
                deny: BigInt(ow.deny)
              }))
            : undefined;

        await existing
          .edit({
            name: c.name,
            topic: 'topic' in existing ? c.topic : undefined,
            nsfw: 'nsfw' in existing ? c.nsfw : undefined,
            rateLimitPerUser: 'rateLimitPerUser' in existing ? c.rateLimitPerUser : undefined,
            permissionOverwrites: overwrites
          })
          .then(() => {
            report.channelsUpdated += 1;
            if (overwrites) report.permissionsUpdated += 1;
          })
          .catch((err) => report.errors.push(`CHANNEL_${c.id}: ${err.message}`));
      }
    }

    const historyEntry = {
      id: `rst_${Date.now()}`,
      guildId: guild.id,
      backupId,
      actorId,
      restoredAt: new Date().toISOString(),
      status: report.errors.length ? 'partial' : 'success',
      report
    };

    await this.db.recordBackupRestore?.(guild.id, historyEntry);
    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'BACKUP_RESTORE',
      target: backupId,
      before: null,
      after: historyEntry.status
    });

    if (this.logging) {
      await this.logging.log(guild, 'adminActions', {
        executorId: actorId,
        details: `استعادة نسخة احتياطية \`${backupId}\` — الحالة: ${historyEntry.status}`
      }).catch(() => null);
    }

    return historyEntry;
  }

  async getRestoreHistory(guildId, limit = 50) {
    const list = (await this.db.getBackupRestoreHistory?.(guildId)) || [];
    return [...list]
      .sort((a, b) => new Date(b.restoredAt).getTime() - new Date(a.restoredAt).getTime())
      .slice(0, limit);
  }
}

module.exports = { BackupSystem, DEFAULT_BACKUP_CONFIG };
