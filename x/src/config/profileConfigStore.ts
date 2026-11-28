import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { profilesFileSchema, type AgentProfileConfig } from './config';

/** Persists the dynamic agent-pool profile list (config/profiles.json). */
export class ProfileConfigStore {
  constructor(private readonly filePath: string) {}

  load(): AgentProfileConfig[] {
    if (!existsSync(this.filePath)) return [];
    return profilesFileSchema.parse(JSON.parse(readFileSync(this.filePath, 'utf8'))).profiles.map((profile) => ({
      ...profile,
      instanceId: profile.instanceId ?? profile.id,
      enabled: profile.enabled ?? true,
    }));
  }

  save(profiles: AgentProfileConfig[]): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify({ profiles }, null, 2) + '\n', { mode: 0o600 });
  }

  ensure(profiles: AgentProfileConfig[]): void {
    if (!existsSync(this.filePath)) {
      this.save(profiles);
    }
  }

  remove(id: string): void {
    this.save(this.load().filter((profile) => profile.id !== id));
  }
}
