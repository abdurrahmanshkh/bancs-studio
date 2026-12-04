import { defaultConfig, type Config } from '../shared/config.js';
import { Settings } from '../server/settings.js';
import { SimulationAdapter } from '../server/simulation.js';
import { createStudio } from '../server/app.js';

export function fixtureConfig(): Config {
  return { ...defaultConfig(), mode: 'simulation', storageApproved: true, enabled: [] };
}

export function fixtureStudio(vault: string, host: string) {
  const settings = new Settings(vault, fixtureConfig());
  return createStudio(settings, host, undefined, new SimulationAdapter(settings.current()));
}
