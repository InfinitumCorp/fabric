import { CumulusID } from './cumulus/cumulus-id.js';
import { getSupabaseClient } from './db/supabase.js';
import type { ThemeConfig } from './theme.js';
import type { UsageEvent } from './usage.js';

/**
 * Cumulus://ID Guard and Context
 * Manages authentication state, device binding, and security context
 */

export interface CumulusGuardContext {
  cumulusId: string;
  deviceId: string;
  isAuthenticated: boolean;
  theme: ThemeConfig;
  lastActive: Date;
  deviceBinding: {
    isBound: boolean;
    bindDate: Date | null;
    lastVerified: Date | null;
  };
  permissions: {
    canSendMessage: boolean;
    canCreateGroups: boolean;
    canUploadFiles: boolean;
    canVoiceCall: boolean;
  };
}

export interface GuardConfig {
  autoBindOnLogin?: boolean;
  requireDeviceVerification?: boolean;
  sessionTimeoutMinutes?: number;
  maxConcurrentDevices?: number;
}

export class CumulusGuard {
  private static instance: CumulusGuard;
  private context: CumulusGuardContext | null = null;
  private supabase = getSupabaseClient();
  private config: GuardConfig = {
    autoBindOnLogin: true,
    requireDeviceVerification: false,
    sessionTimeoutMinutes: 30,
    maxConcurrentDevices: 3,
  };

  private constructor() {}

  static getInstance(): CumulusGuard {
    if (!CumulusGuard.instance) {
      CumulusGuard.instance = new CumulusGuard();
    }
    return CumulusGuard.instance;
  }

  async initialize(config?: Partial<GuardConfig>): Promise<void> {
    if (config) {
      this.config = { ...this.config, ...config };
    }

    // Check for existing session
    const savedSession = localStorage.getItem('cumulus_guard_session');
    if (savedSession) {
      try {
        const session = JSON.parse(savedSession);
        this.context = session;
        this.validateSession();
      } catch (e) {
        localStorage.removeItem('cumulus_guard_session');
      }
    }
  }

  private validateSession(): void {
    if (!this.context) return;

    const now = new Date();
    const sessionAge = (now.getTime() - this.context.lastActive.getTime()) / 60000;

    if (sessionAge > this.config.sessionTimeoutMinutes!) {
      this.logout();
      throw new Error('Session expired');
    }

    this.context.lastActive = now;
    this.saveSession();
  }

  async login(cumulusId: string, deviceId: string): Promise<CumulusGuardContext> {
    try {
      // Verify Cumulus://ID
      const verified = await this.verifyCumulusID(cumulusId);
      if (!verified) {
        throw new Error('Invalid Cumulus://ID');
      }

      // Check device binding
      const isBound = await this.checkDeviceBinding(cumulusId, deviceId);

      // Create context
      this.context = {
        cumulusId,
        deviceId,
        isAuthenticated: true,
        theme: {
          cumulusId,
          deviceId,
          themeName: 'system',
          accentColor: '#6366f1',
          fontFamily: 'system-ui',
          fontSize: 'medium',
          reducedMotion: false,
          updatedAt: new Date(),
        },
        lastActive: new Date(),
        deviceBinding: {
          isBound,
          bindDate: isBound ? new Date() : null,
          lastVerified: isBound ? new Date() : null,
        },
        permissions: {
          canSendMessage: true,
          canCreateGroups: true,
          canUploadFiles: true,
          canVoiceCall: true,
        },
      };

      // Auto-bind if enabled
      if (this.config.autoBindOnLogin && !isBound) {
        await this.bindDevice(cumulusId, deviceId);
      }

      this.saveSession();
      return this.context;
    } catch (error) {
      this.logout();
      throw error;
    }
  }

  private async verifyCumulusID(cumulusId: string): Promise<boolean> {
    // Implementation would verify with Cumulus://ID service
    return true; // Placeholder
  }

  private async checkDeviceBinding(cumulusId: string, deviceId: string): Promise<boolean> {
    // Implementation would check device binding status
    return true; // Placeholder
  }

  private async bindDevice(cumulusId: string, deviceId: string): Promise<void> {
    // Implementation would bind device to Cumulus://ID
  }

  logout(): void {
    this.context = null;
    localStorage.removeItem('cumulus_guard_session');
  }

  getContext(): CumulusGuardContext | null {
    return this.context;
  }

  isAuthenticated(): boolean {
    return this.context?.isAuthenticated ?? false;
  }

  getPermissions(): CumulusGuardContext['permissions'] {
    return this.context?.permissions ?? {
      canSendMessage: false,
      canCreateGroups: false,
      canUploadFiles: false,
      canVoiceCall: false,
    };
  }

  saveSession(): void {
    if (this.context) {
      localStorage.setItem('cumulus_guard_session', JSON.stringify(this.context));
    }
  }

  async trackUsage(event: UsageEvent): Promise<void> {
    if (!this.context) return;

    // Implementation would track usage events
  }

  async updateTheme(theme: Partial<ThemeConfig>): Promise<void> {
    if (!this.context) return;

    this.context.theme = {
      ...this.context.theme,
      ...theme,
      updatedAt: new Date(),
    };

    this.saveSession();
  }
}

export const useCumulusGuard = () => {
  const guard = CumulusGuard.getInstance();
  const [context, setContext] = useState<CumulusGuardContext | null>(null);

  useEffect(() => {
    guard.initialize();
    setContext(guard.getContext());

    const interval = setInterval(() => {
      guard.validateSession();
      setContext(guard.getContext());
    }, 60000); // Check every minute

    return () => clearInterval(interval);
  }, []);

  return {
    context,
    isAuthenticated: guard.isAuthenticated(),
    getPermissions: guard.getPermissions,
    login: guard.login.bind(guard),
    logout: guard.logout.bind(guard),
    updateTheme: guard.updateTheme.bind(guard),
    trackUsage: guard.trackUsage.bind(guard),
  };
};
