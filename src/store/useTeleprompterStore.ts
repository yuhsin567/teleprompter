import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { PrompterSettings, ScriptDocument } from '../types/teleprompter';
import { SAMPLE_SCRIPTS } from '../data/sampleScripts';

export const DEFAULT_SETTINGS: PrompterSettings = {
  fontSize: 52,
  lineHeight: 1.6,
  contentWidth: 72,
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
  countdownSeconds: 3,
  speechEngine: 'browser',
  deepgramApiKey: '',
};

interface TeleprompterState {
  scripts: ScriptDocument[];
  activeScriptId: string;
  settings: PrompterSettings;

  selectScript: (id: string) => void;
  createScript: (title?: string, content?: string) => string;
  updateScript: (id: string, patch: Partial<Pick<ScriptDocument, 'title' | 'content'>>) => void;
  duplicateScript: (id: string) => string | null;
  deleteScript: (id: string) => void;
  updateSettings: (patch: Partial<PrompterSettings>) => void;
  resetSettings: () => void;
}

function generateId(): string {
  return `script-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const useTeleprompterStore = create<TeleprompterState>()(
  persist(
    (set, get) => ({
      scripts: SAMPLE_SCRIPTS,
      activeScriptId: SAMPLE_SCRIPTS[0].id,
      settings: DEFAULT_SETTINGS,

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
        set((state) => ({
          settings: { ...state.settings, ...patch },
        }));
      },

      resetSettings: () => set({ settings: DEFAULT_SETTINGS }),
    }),
    {
      name: 'flowprompt-storage-v1',
      merge: (persistedState, currentState) => {
        const persisted = (persistedState as Partial<TeleprompterState> | undefined) ?? {};
        return {
          ...currentState,
          ...persisted,
          settings: {
            ...DEFAULT_SETTINGS,
            ...(persisted.settings ?? {}),
          },
        };
      },
    }
  )
);
