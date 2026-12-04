import { join } from 'node:path';
import type { z } from 'zod';
import { capabilities, capabilityAllowed, configSchema, customAliasSchema, defaultConfig, defaultRetention, serverIds, settingsSchema } from '../shared/config.js';
import type { Config } from '../shared/config.js';
import { AppError } from '../shared/contracts.js';
import { readJson, writeJson } from './vault.js';

export class Settings {
  private disabled = false;
  private writes = Promise.resolve();

  constructor(readonly vault: string, private active: Config, private pending: Config = active) {}

  static async load(vault: string): Promise<Settings> {
    const path = join(vault, 'config.json');
    const parsed = configSchema.safeParse(await readJson<unknown>(path, null) ?? defaultConfig());
    if (!parsed.success) throw new AppError('Invalid config.json. Review the Windows setup guide and validate the local configuration.', 500, 'CONFIG_INVALID');
    if (parsed.data.mode === 'simulation') {
      const defaults = defaultConfig();
      parsed.data.servers.d1be.commands = { ...defaults.servers.d1be.commands, ...parsed.data.servers.d1be.commands };
      Object.assign(parsed.data, { mode: defaults.mode, enabled: defaults.enabled, storageApproved: false });
    }
    await writeJson(path, parsed.data);
    return new Settings(vault, parsed.data, parsed.data);
  }

  current = (): Config => this.disabled ? { ...this.active, enabled: [], storageApproved: false } : this.active;

  describe() {
    const current = this.current();
    const { mode, enabled, storageApproved, servers } = current;
    return {
      mode, enabled, storageApproved, disabled: this.disabled, vault: this.vault,
      requiresRestart: this.active !== this.pending,
      pending: { mode: this.pending.mode, enabled: this.pending.enabled, storageApproved: this.pending.storageApproved,
        retention: this.pending.retention ?? defaultRetention },
      availability: Object.fromEntries(serverIds.map(id => [id, capabilities.filter(cap => capabilityAllowed(current, id, cap))])),
      pendingAliases: Object.fromEntries(serverIds.map(id => [id, this.pending.servers[id].aliases])),
      servers: Object.fromEntries(Object.entries(servers).map(([id, { alias, name, home, root, aliases, allowedRoots, logRoots, profile, transfer, plainFileWriteRoots }]) =>
        [id, { alias, name, home, root, aliases, allowedRoots, logRoots, profile, transfer, plainFileWriteRoots }])),
    };
  }

  private async save(change: (config: Config) => Config, approveActive = false) {
    const save = this.writes.catch(() => undefined).then(async () => {
      const hadPending = this.pending !== this.active;
      const next = change(this.pending);
      await writeJson(join(this.vault, 'config.json'), next);
      this.pending = next;
      if (approveActive) this.active = hadPending ? { ...this.active, storageApproved: true } : next;
    });
    this.writes = save;
    await save;
    return this.describe();
  }

  async approveStorage() {
    if (this.disabled) throw new AppError('Restart Studio to restore access.', 409);
    return this.save(previous => ({ ...previous, storageApproved: true }), true);
  }

  async update(input: z.infer<typeof settingsSchema>, emergency = false) {
    if (emergency) this.disabled = true;
    if (input.mode === 'simulation') throw new AppError('Choose a live access profile.');
    if (!emergency && !input.storageApproved) throw new AppError('Authorise local storage and usage before enabling live mode.');
    if (this.disabled && !emergency) throw new AppError('Live access is disabled. Restart before configuring a live mode.', 409);
    return this.save(config => ({ ...config, ...input, enabled: [...new Set(input.enabled)] }));
  }

  async enableSourcePublishing(expectedPath: string) {
    return this.save(config => {
      const officeSource = defaultConfig().servers.d1be.aliases.src;
      if (this.disabled || !this.active.storageApproved || !config.storageApproved || config.mode === 'read-only') {
        throw new AppError('Approve office access in a development profile before configuring publishing.', 403);
      }
      if (expectedPath !== officeSource || config.servers.d1be.aliases.src !== officeSource ||
          this.active.servers.d1be.aliases.src !== officeSource || config.servers.d1be.plainFileWriteRoots?.length) {
        throw new AppError('Use the trusted vault configuration for custom publishing directories.', 409);
      }
      const profile = { ...config.servers.d1be, plainFileWriteRoots: [officeSource] };
      return configSchema.parse({ ...config, servers: { ...config.servers, d1be: profile },
        enabled: [...new Set([...config.enabled, 'remote.push', 'remote.rollback'])] });
    });
  }

  async updateAlias(input: z.infer<typeof customAliasSchema>) {
    return this.save(config => {
      const server = config.servers[input.server];
      const aliases = { ...server.aliases };
      if (input.path === null) delete aliases[input.name];
      else aliases[input.name] = input.path;
      return configSchema.parse({ ...config, servers: { ...config.servers, [input.server]: { ...server, aliases } } });
    });
  }
}
