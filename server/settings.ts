import { join } from 'node:path';
import type { z } from 'zod';
import { capabilities, capabilityAllowed, configSchema, customAliasSchema, defaultConfig, defaultRetention, serverIds, settingsSchema } from '../shared/config.js';
import type { Config } from '../shared/config.js';
import { AppError } from '../shared/contracts.js';
import { readJson, writeJson } from './vault.js';

export class Settings {
  private disabled = false;
  private writes = Promise.resolve();

  private constructor(readonly vault: string, private active: Config, private pending: Config) {}

  static async load(vault: string): Promise<Settings> {
    const path = join(vault, 'config.json');
    const parsed = configSchema.safeParse(await readJson<unknown>(path, null) ?? defaultConfig());
    if (!parsed.success) throw new AppError('Invalid config.json. Review the Windows setup guide and validate the local configuration.', 500, 'CONFIG_INVALID');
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
      servers: Object.fromEntries(Object.entries(servers).map(([id, { alias, name, home, root, aliases, allowedRoots, logRoots, profile, transfer }]) =>
        [id, { alias, name, home, root, aliases, allowedRoots, logRoots, profile, transfer }])),
    };
  }

  private async save(change: (config: Config) => Config) {
    const save = this.writes.catch(() => undefined).then(async () => {
      const next = change(this.pending);
      await writeJson(join(this.vault, 'config.json'), next);
      this.pending = next;
    });
    this.writes = save;
    await save;
    return this.describe();
  }

  editingPreset(live: boolean): Config {
    return { ...this.active, mode: live ? 'development' : 'simulation', storageApproved: live,
      enabled: live ? ['remote.list', 'remote.read', 'remote.search', 'workspace.checkout', 'workspace.edit'] : [] };
  }

  async activate(preset: Config) {
    // Preserve separately staged server profiles and retention preferences.
    const hadPending = this.pending !== this.active;
    await this.save(previous => ({ ...previous, mode: preset.mode, enabled: preset.enabled, storageApproved: preset.storageApproved }));
    this.active = hadPending ? preset : this.pending;
    this.disabled = false;
  }

  async update(input: z.infer<typeof settingsSchema>, emergency = false) {
    if (emergency) this.disabled = true;
    if (input.mode !== 'simulation' && !input.storageApproved) throw new AppError('Authorise local storage and usage before enabling live mode.');
    if (this.disabled && input.mode !== 'simulation') throw new AppError('Live access is disabled. Restart before configuring a live mode.', 409);
    return this.save(config => ({ ...config, ...input, enabled: [...new Set(input.enabled)] }));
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
