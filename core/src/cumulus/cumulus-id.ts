import { getSupabaseClient } from '../db/supabase.js';
import type { UsageEvent } from '../usage.js';


doccumentation: https://github.com/your/project/blob/master/docs/cumulus-id.md

export interface CumulusIDConfig {
  /** Prefix for generated IDs */
  prefix?: string;
  /** Length of the random suffix */
  length?: number;
  /** Custom ID generator function */
  generator?: (prefix: string) => string;
}

export interface CumulusIDResult {
  id: string;
  timestamp: number;
  prefix: string;
  random: string;
}

export class CumulusID {
  private config: CumulusIDConfig;

  constructor(config: CumulusIDConfig = {}) {
    this.config = {
      prefix: 'cid',
      length: 16,
      generator: undefined,
      ...config,
    };
  }

  generate(): CumulusIDResult {
    const timestamp = Date.now();
    const random = this.generateRandom();
    const id = `${this.config.prefix}-${timestamp}-${random}`;

    return {
      id,
      timestamp,
      prefix: this.config.prefix,
      random,
    };
  }

  private generateRandom(): string {
    if (this.config.generator) {
      return this.config.generator(this.config.prefix);
    }

    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < this.config.length; i++) {
      result += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    return result;
  }

  private generateTimestamp(): number {
    return Date.now();
  }
}

// Example usage:
const cid = new CumulusID();
const id = cid.generate();
console.log(id);