import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type {
  DeviceLayoutProfile,
  DeviceProfileKey,
  PrompterSettings,
  PrompterTheme,
  ScriptDocument,
} from '../types/teleprompter';
import { SAMPLE_SCRIPTS } from '../data/sampleScripts';
import {
  DEFAULT_FOLLOW_PRESET,
  getFollowPresetSettingsPatch,
  isFollowPreset,
} from '../engine/followPresets';

export function detectDeviceProfile(): DeviceProfileKey {
  if (typeof window === 'undefined') return 'desktop';
  const w = window.innerWidth;
  if (w < 640) return 'mobile';
  if (w <= 1080) return 'tablet';
  return 'desktop';
}

export const DEFAULT_DEVICE_LAYOUTS: Record<DeviceProfileKey, DeviceLayoutProfile> = {
  mobile: { fontSize: 34, contentWidth: 92, lineHeight: 1.55 },
  tablet: { fontSize: 64, contentWidth: 78, lineHeight: 1.6 },
  desktop: { fontSize: 52, contentWidth: 72, lineHeight: 1.6 },
};

export function getDefaultSettingsForDevice(
  profile: DeviceProfileKey = detectDeviceProfile()
): PrompterSettings {
  const layout = DEFAULT_DEVICE_LAYOUTS[profile];
  return {
    fontSize: layout.fontSize,
    lineHeight: layout.lineHeight,
    contentWidth: layout.contentWidth,
    guideLinePosition: 32,
    mirrorHorizontal: false,
    mirrorVertical: false,
    theme: 'obsidian',
    autoScrollSpeed: 65,
    language: 'zh-TW',
    sensitivity: 'balanced',
    selectedMicId: '',
    showLiveTranscript: true,
    showReadingGuide: true,
    dimReadText: true,
    wordsPerMinute: 220,
    scrollLeadLines: 1.0,
    micNoiseGate: 0,
    countdownSeconds: 3,
    speechEngine: 'browser',
    deepgramApiKey: '',
    followPreset: DEFAULT_FOLLOW_PRESET,
  };
}

export const DEFAULT_SETTINGS: PrompterSettings = getDefaultSettingsForDevice('desktop');

interface TeleprompterState {
  scripts: ScriptDocument[];
  activeScriptId: string;
  settings: PrompterSettings;
  deviceLayouts: Record<DeviceProfileKey, DeviceLayoutProfile>;
  activeDeviceProfile: DeviceProfileKey;

  selectScript: (id: string) => void;
  createScript: (title?: string, content?: string) => string;
  updateScript: (id: string, patch: Partial<Pick<ScriptDocument, 'title' | 'content'>>) => void;
  duplicateScript: (id: string) => string | null;
  deleteScript: (id: string) => void;
  updateSettings: (patch: Partial<PrompterSettings>) => void;
  syncDeviceProfile: (profile?: DeviceProfileKey) => void;
  resetSettings: () => void;
}

function generateId(): string {
  return `script-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function isValidTheme(value: unknown): value is PrompterTheme {
  return value === 'obsidian' || value === 'pure-black' || value === 'contrast-yellow';
}

const initialProfile = detectDeviceProfile();

export const useTeleprompterStore = create<TeleprompterState>()(
  persist(
    (set, get) => ({
      scripts: SAMPLE_SCRIPTS,
      activeScriptId: SAMPLE_SCRIPTS[0].id,
      settings: getDefaultSettingsForDevice(initialProfile),
      deviceLayouts: { ...DEFAULT_DEVICE_LAYOUTS },
      activeDeviceProfile: initialProfile,

      selectScript: (id) => set({ activeScriptId: id }),

      createScript: (title = '未命名講稿', content = '') => {
        const now = Date.now();
        const newDoc: ScriptDocument = {
          id: generateId(),
          title,
          content,
          createdAt: now,
          updatedAt: now,
        };
        set((state) => ({
          scripts: [newDoc, ...state.scripts],
          activeScriptId: newDoc.id,
        }));
        return newDoc.id;
      },

      updateScript: (id, patch) => {
        set((state) => ({
          scripts: state.scripts.map((doc) =>
            doc.id === id ? { ...doc, ...patch, updatedAt: Date.now() } : doc
          ),
        }));
      },

      duplicateScript: (id) => {
        const source = get().scripts.find((s) => s.id === id);
        if (!source) return null;
        const now = Date.now();
        const copy: ScriptDocument = {
          id: generateId(),
          title: `${source.title} (副本)`,
          content: source.content,
          createdAt: now,
          updatedAt: now,
        };
        set((state) => ({
          scripts: [copy, ...state.scripts],
          activeScriptId: copy.id,
        }));
        return copy.id;
      },

      deleteScript: (id) => {
        set((state) => {
          const remaining = state.scripts.filter((s) => s.id !== id);
          if (remaining.length === 0) {
            const fallback: ScriptDocument = {
              id: generateId(),
              title: '未命名講稿',
              content: '',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            return { scripts: [fallback], activeScriptId: fallback.id };
          }
          const nextActive =
            state.activeScriptId === id ? remaining[0].id : state.activeScriptId;
          return { scripts: remaining, activeScriptId: nextActive };
        });
      },

      updateSettings: (patch) => {
        set((state) => {
          const presetDefaults =
            patch.followPreset !== undefined && isFollowPreset(patch.followPreset)
              ? getFollowPresetSettingsPatch(patch.followPreset)
              : undefined;
          const nextSettings: PrompterSettings = {
            ...state.settings,
            ...(presetDefaults ?? {}),
            ...patch,
          };
          const profile = detectDeviceProfile();
          const hasLayoutChange =
            patch.fontSize !== undefined ||
            patch.contentWidth !== undefined ||
            patch.lineHeight !== undefined;

          return {
            settings: nextSettings,
            activeDeviceProfile: profile,
            deviceLayouts: hasLayoutChange
              ? {
                  ...state.deviceLayouts,
                  [profile]: {
                    fontSize: nextSettings.fontSize,
                    contentWidth: nextSettings.contentWidth,
                    lineHeight: nextSettings.lineHeight,
                  },
                }
              : state.deviceLayouts,
          };
        });
      },

      syncDeviceProfile: (profile = detectDeviceProfile()) => {
        set((state) => {
          if (state.activeDeviceProfile === profile) return state;
          const layout = state.deviceLayouts[profile] ?? DEFAULT_DEVICE_LAYOUTS[profile];
          return {
            activeDeviceProfile: profile,
            settings: {
              ...state.settings,
              fontSize: layout.fontSize,
              contentWidth: layout.contentWidth,
              lineHeight: layout.lineHeight,
            },
          };
        });
      },

      resetSettings: () => {
        const profile = detectDeviceProfile();
        const defaults = getDefaultSettingsForDevice(profile);
        set((state) => ({
          settings: defaults,
          activeDeviceProfile: profile,
          deviceLayouts: {
            ...state.deviceLayouts,
            [profile]: { ...DEFAULT_DEVICE_LAYOUTS[profile] },
          },
        }));
      },
    }),
    {
      name: 'flowprompt-storage-v1',
      merge: (persistedState, currentState) => {
        const persisted = (persistedState as Partial<TeleprompterState> | undefined) ?? {};
        const profile = detectDeviceProfile();
        const mergedLayouts: Record<DeviceProfileKey, DeviceLayoutProfile> = {
          mobile: {
            ...DEFAULT_DEVICE_LAYOUTS.mobile,
            ...(persisted.deviceLayouts?.mobile ?? {}),
          },
          tablet: {
            ...DEFAULT_DEVICE_LAYOUTS.tablet,
            ...(persisted.deviceLayouts?.tablet ?? {}),
          },
          desktop: {
            ...DEFAULT_DEVICE_LAYOUTS.desktop,
            ...(persisted.deviceLayouts?.desktop ?? {}),
          },
        };
        const baseDefaults = getDefaultSettingsForDevice(profile);
        const persistedSettings: Partial<PrompterSettings> = persisted.settings ?? {};
        const mergedSettings: PrompterSettings = {
          ...baseDefaults,
          ...persistedSettings,
          theme: isValidTheme(persistedSettings.theme)
            ? persistedSettings.theme
            : baseDefaults.theme,
          followPreset: isFollowPreset(persistedSettings.followPreset)
            ? persistedSettings.followPreset
            : baseDefaults.followPreset,
          // Apply device-specific layout profile if persisted state predates deviceLayouts
          fontSize: persisted.deviceLayouts
            ? mergedLayouts[profile].fontSize
            : profile === 'mobile' && persistedSettings.fontSize === 52
            ? DEFAULT_DEVICE_LAYOUTS.mobile.fontSize
            : persistedSettings.fontSize ?? baseDefaults.fontSize,
          contentWidth: persisted.deviceLayouts
            ? mergedLayouts[profile].contentWidth
            : profile === 'mobile' && persistedSettings.contentWidth === 72
            ? DEFAULT_DEVICE_LAYOUTS.mobile.contentWidth
            : persistedSettings.contentWidth ?? baseDefaults.contentWidth,
          lineHeight: persisted.deviceLayouts
            ? mergedLayouts[profile].lineHeight
            : persistedSettings.lineHeight ?? baseDefaults.lineHeight,
        };
        return {
          ...currentState,
          ...persisted,
          activeDeviceProfile: profile,
          deviceLayouts: mergedLayouts,
          settings: mergedSettings,
        };
      },
    }
  )
);
