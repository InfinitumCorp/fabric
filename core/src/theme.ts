import { CumulusID } from './cumulus/cumulus-id.js';
import { getSupabaseClient } from './db/supabase.js';
import type { UsageEvent } from './usage.js';

/**
 * Cumulus://ID Theme Configuration
 * Defines visual themes and their application to the UI
 */

export interface ThemeConfig {
  id: string;
  name: string;
  primaryColor: string;
  secondaryColor: string;
  backgroundColor: string;
  textColor: string;
  fontFamily: string;
  borderRadius: string;
  spacing: {
    xs: string;
    sm: string;
    md: string;
    lg: string;
    xl: string;
  };
  shadows: {
    sm: string;
    md: string;
    lg: string;
    xl: string;
  };
  gradients: {
    primary: string;
    secondary: string;
    background: string;
  };
  animations: {
    fadeIn: string;
    slideUp: string;
    pulse: string;
  };
}

export const DEFAULT_THEME: ThemeConfig = {
  id: 'default',
  name: 'Default',
  primaryColor: '#6366f1',
  secondaryColor: '#8b5cf6',
  backgroundColor: '#0f172a',
  textColor: '#f8fafc',
  fontFamily: 'Inter, system-ui, sans-serif',
  borderRadius: '0.5rem',
  spacing: {
    xs: '0.25rem',
    sm: '0.5rem',
    md: '1rem',
    lg: '1.5rem',
    xl: '2rem',
  },
  shadows: {
    sm: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
    lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
    xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)',
  },
  gradients: {
    primary: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)',
    secondary: 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)',
    background: 'linear-gradient(180deg, #0f172a 0%, #1e293b 100%)',
  },
  animations: {
    fadeIn: 'fadeIn 0.3s ease-in-out',
    slideUp: 'slideUp 0.4s ease-out',
    pulse: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
  },
};

export const DARK_THEME: ThemeConfig = {
  id: 'dark',
  name: 'Dark',
  primaryColor: '#6366f1',
  secondaryColor: '#8b5cf6',
  backgroundColor: '#0f172a',
  textColor: '#f8fafc',
  fontFamily: 'Inter, system-ui, sans-serif',
  borderRadius: '0.5rem',
  spacing: {
    xs: '0.25rem',
    sm: '0.5rem',
    md: '1rem',
    lg: '1.5rem',
    xl: '2rem',
  },
  shadows: {
    sm: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
    lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
    xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)',
  },
  gradients: {
    primary: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)',
    secondary: 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)',
    background: 'linear-gradient(180deg, #0f172a 0%, #1e293b 100%)',
  },
  animations: {
    fadeIn: 'fadeIn 0.3s ease-in-out',
    slideUp: 'slideUp 0.4s ease-out',
    pulse: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
  },
};

export const LIGHT_THEME: ThemeConfig = {
  id: 'light',
  name: 'Light',
  primaryColor: '#4f46e5',
  secondaryColor: '#7c3aed',
  backgroundColor: '#f8fafc',
  textColor: '#0f172a',
  fontFamily: 'Inter, system-ui, sans-serif',
  borderRadius: '0.5rem',
  spacing: {
    xs: '0.25rem',
    sm: '0.5rem',
    md: '1rem',
    lg: '1.5rem',
    xl: '2rem',
  },
  shadows: {
    sm: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
    lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
    xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)',
  },
  gradients: {
    primary: 'linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%)',
    secondary: 'linear-gradient(135deg, #ec4899 0%, #7c3aed 100%)',
    background: 'linear-gradient(180deg, #f8fafc 0%, #e2e8f0 100%)',
  },
  animations: {
    fadeIn: 'fadeIn 0.3s ease-in-out',
    slideUp: 'slideUp 0.4s ease-out',
    pulse: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
  },
};

export const NEON_THEME: ThemeConfig = {
  id: 'neon',
  name: 'Neon',
  primaryColor: '#00ff88',
  secondaryColor: '#00d4ff',
  backgroundColor: '#0a0a0a',
  textColor: '#ffffff',
  fontFamily: 'Inter, system-ui, sans-serif',
  borderRadius: '0.5rem',
  spacing: {
    xs: '0.25rem',
    sm: '0.5rem',
    md: '1rem',
    lg: '1.5rem',
    xl: '2rem',
  },
  shadows: {
    sm: '0 0 5px #00ff88, 0 1px 2px 0 rgb(0 0 0 / 0.05)',
    md: '0 0 10px #00ff88, 0 4px 6px -1px rgb(0 0 0 / 0.1)',
    lg: '0 0 20px #00ff88, 0 10px 15px -3px rgb(0 0 0 / 0.1)',
    xl: '0 0 30px #00ff88, 0 20px 25px -5px rgb(0 0 0 / 0.1)',
  },
  gradients: {
    primary: 'linear-gradient(135deg, #00ff88 0%, #00d4ff 100%)',
    secondary: 'linear-gradient(135deg, #ff00ff 0%, #00d4ff 100%)',
    background: 'linear-gradient(180deg, #0a0a0a 0%, #1a1a2e 100%)',
  },
  animations: {
    fadeIn: 'fadeIn 0.3s ease-in-out',
    slideUp: 'slideUp 0.4s ease-out',
    pulse: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
  },
};

export const OCEAN_THEME: ThemeConfig = {
  id: 'ocean',
  name: 'Ocean',
  primaryColor: '#0ea5e9',
  secondaryColor: '#06b6d4',
  backgroundColor: '#0c4a6e',
  textColor: '#f0f9ff',
  fontFamily: 'Inter, system-ui, sans-serif',
  borderRadius: '0.5rem',
  spacing: {
    xs: '0.25rem',
    sm: '0.5rem',
    md: '1rem',
    lg: '1.5rem',
    xl: '2rem',
  },
  shadows: {
    sm: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
    lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
    xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)',
  },
  gradients: {
    primary: 'linear-gradient(135deg, #0ea5e9 0%, #06b6d4 100%)',
    secondary: 'linear-gradient(135deg, #3b82f6 0%, #06b6d4 100%)',
    background: 'linear-gradient(180deg, #0c4a6e 0%, #0f172a 100%)',
  },
  animations: {
    fadeIn: 'fadeIn 0.3s ease-in-out',
    slideUp: 'slideUp 0.4s ease-out',
    pulse: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
  },
};

export const FOREST_THEME: ThemeConfig = {
  id: 'forest',
  name: 'Forest',
  primaryColor: '#22c55e',
  secondaryColor: '#16a34a',
  backgroundColor: '#14532d',
  textColor: '#f0fdf4',
  fontFamily: 'Inter, system-ui, sans-serif',
  borderRadius: '0.5rem',
  spacing: {
    xs: '0.25rem',
    sm: '0.5rem',
    md: '1rem',
    lg: '1.5rem',
    xl: '2rem',
  },
  shadows: {
    sm: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
    lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
    xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)',
  },
  gradients: {
    primary: 'linear-gradient(135deg, #22c55e 0%, #16a34a 100%)',
    secondary: 'linear-gradient(135deg, #4ade80 0%, #16a34a 100%)',
    background: 'linear-gradient(180deg, #14532d 0%, #1e293b 100%)',
  },
  animations: {
    fadeIn: 'fadeIn 0.3s ease-in-out',
    slideUp: 'slideUp 0.4s ease-out',
    pulse: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
  },
};

export const SUNSET_THEME: ThemeConfig = {
  id: 'sunset',
  name: 'Sunset',
  primaryColor: '#f97316',
  secondaryColor: '#ec4899',
  backgroundColor: '#4c0519',
  textColor: '#fff1f2',
  fontFamily: 'Inter, system-ui, sans-serif',
  borderRadius: '0.5rem',
  spacing: {
    xs: '0.25rem',
    sm: '0.5rem',
    md: '1rem',
    lg: '1.5rem',
    xl: '2rem',
  },
  shadows: {
    sm: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
    lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
    xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)',
  },
  gradients: {
    primary: 'linear-gradient(135deg, #f97316 0%, #ec4899 100%)',
    secondary: 'linear-gradient(135deg, #fb923c 0%, #ec4899 100%)',
    background: 'linear-gradient(180deg, #4c0519 0%, #1e293b 100%)',
  },
  animations: {
    fadeIn: 'fadeIn 0.3s ease-in-out',
    slideUp: 'slideUp 0.4s ease-out',
    pulse: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
  },
};

export const THEMES: ThemeConfig[] = [
  DEFAULT_THEME,
  DARK_THEME,
  LIGHT_THEME,
  NEON_THEME,
  OCEAN_THEME,
  FOREST_THEME,
  SUNSET_THEME,
];

export class ThemeManager {
  private currentTheme: ThemeConfig;
  private cumulusId: string;
  private supabase = getSupabaseClient();

  constructor(cumulusId: string, initialTheme?: ThemeConfig) {
    this.cumulusId = cumulusId;
    this.currentTheme = initialTheme || DEFAULT_THEME;
  }

  async loadThemeFromStorage(): Promise<ThemeConfig> {
    try {
      const { data, error } = await this.supabase
        .from('user_preferences')
        .select('theme_id')
        .eq('cumulus_id', this.cumulusId)
        .single();

      if (error) {
        console.warn('Failed to load theme from storage:', error);
        return DEFAULT_THEME;
      }

      const theme = THEMES.find(t => t.id === data.theme_id);
      if (theme) {
        this.currentTheme = theme;
        return theme;
      }

      return DEFAULT_THEME;
    } catch (err) {
      console.error('Error loading theme:', err);
      return DEFAULT_THEME;
    }
  }

  async saveTheme(themeId: string): Promise<void> {
    try {
      const { error } = await this.supabase
        .from('user_preferences')
        .upsert({
          cumulus_id: this.cumulusId,
          theme_id: themeId,
          updated_at: new Date().toISOString(),
        });

      if (error) {
        console.error('Failed to save theme:', error);
        throw error;
      }

      this.currentTheme = THEMES.find(t => t.id === themeId) || DEFAULT_THEME;
    } catch (err) {
      console.error('Error saving theme:', err);
      throw err;
    }
  }

  getCurrentTheme(): ThemeConfig {
    return this.currentTheme;
  }

  setTheme(theme: ThemeConfig): void {
    this.currentTheme = theme;
  }

  getThemeById(id: string): ThemeConfig | undefined {
    return THEMES.find(t => t.id === id);
  }

  getAllThemes(): ThemeConfig[] {
    return [...THEMES];
  }

  applyThemeToElement(element: HTMLElement): void {
    const theme = this.currentTheme;
    element.style.setProperty('--primary-color', theme.primaryColor);
    element.style.setProperty('--secondary-color', theme.secondaryColor);
    element.style.setProperty('--background-color', theme.backgroundColor);
    element.style.setProperty('--text-color', theme.textColor);
    element.style.setProperty('--font-family', theme.fontFamily);
    element.style.setProperty('--border-radius', theme.borderRadius);
    element.style.setProperty('--spacing-xs', theme.spacing.xs);
    element.style.setProperty('--spacing-sm', theme.spacing.sm);
    element.style.setProperty('--spacing-md', theme.spacing.md);
    element.style.setProperty('--spacing-lg', theme.spacing.lg);
    element.style.setProperty('--spacing-xl', theme.spacing.xl);
    element.style.setProperty('--shadow-sm', theme.shadows.sm);
    element.style.setProperty('--shadow-md', theme.shadows.md);
    element.style.setProperty('--shadow-lg', theme.shadows.lg);
    element.style.setProperty('--shadow-xl', theme.shadows.xl);
    element.style.setProperty('--gradient-primary', theme.gradients.primary);
    element.style.setProperty('--gradient-secondary', theme.gradients.secondary);
    element.style.setProperty('--gradient-background', theme.gradients.background);
    element.style.setProperty('--animation-fade-in', theme.animations.fadeIn);
    element.style.setProperty('--animation-slide-up', theme.animations.slideUp);
    element.style.setProperty('--animation-pulse', theme.animations.pulse);
  }

  async applyThemeToElementAsync(element: HTMLElement): Promise<void> {
    const theme = this.currentTheme;
    element.style.setProperty('--primary-color', theme.primaryColor);
    element.style.setProperty('--secondary-color', theme.secondaryColor);
    element.style.setProperty('--background-color', theme.backgroundColor);
    element.style.setProperty('--text-color', theme.textColor);
    element.style.setProperty('--font-family', theme.fontFamily);
    element.style.setProperty('--border-radius', theme.borderRadius);
    element.style.setProperty('--spacing-xs', theme.spacing.xs);
    element.style.setProperty('--spacing-sm', theme.spacing.sm);
    element.style.setProperty('--spacing-md', theme.spacing.md);
    element.style.setProperty('--spacing-lg', theme.spacing.lg);
    element.style.setProperty('--spacing-xl', theme.spacing.xl);
    element.style.setProperty('--shadow-sm', theme.shadows.sm);
    element.style.setProperty('--shadow-md', theme.shadows.md);
    element.style.setProperty('--shadow-lg', theme.shadows.lg);
    element.style.setProperty('--shadow-xl', theme.shadows.xl);
    element.style.setProperty('--gradient-primary', theme.gradients.primary);
    element.style.setProperty('--gradient-secondary', theme.gradients.secondary);
    element.style.setProperty('--gradient-background', theme.gradients.background);
    element.style.setProperty('--animation-fade-in', theme.animations.fadeIn);
    element.style.setProperty('--animation-slide-up', theme.animations.slideUp);
    element.style.setProperty('--animation-pulse', theme.animations.pulse);
  }

  async switchTheme(themeId: string): Promise<ThemeConfig> {
    const theme = this.getThemeById(themeId);
    if (!theme) {
      throw new Error(`Theme not found: ${themeId}`);
    }

    await this.saveTheme(themeId);
    return theme;
  }

  async getThemeHistory(): Promise<ThemeConfig[]> {
    try {
      const { data, error } = await this.supabase
        .from('user_preferences')
        .select('theme_id, updated_at')
        .eq('cumulus_id', this.cumulusId)
        .order('updated_at', { ascending: false })
        .limit(10);

      if (error) {
        console.warn('Failed to load theme history:', error);
        return [];
      }

      return data.map(item => {
        const theme = THEMES.find(t => t.id === item.theme_id);
        return theme || DEFAULT_THEME;
      });
    } catch (err) {
      console.error('Error loading theme history:', err);
      return [];
    }
  }
}

export function createThemeManager(cumulusId: string, initialTheme?: ThemeConfig): ThemeManager {
  return new ThemeManager(cumulusId, initialTheme);
}
