import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { memStorage } = vi.hoisted(() => {
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
    clear: () => mem.clear(),
  };
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: storage },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  return { memStorage: mem };
});

import { parseScript } from '../engine/tokenizer';
import { useTeleprompterStore } from '../store/useTeleprompterStore';
import {
  EyeLineReadingBand,
  PROMPTER_THEME_STYLES,
  getPrompterThemeStyle,
  isStageBlankMarginTarget,
} from './PrompterStageChrome';
import { PrompterScriptContent } from './PrompterScriptContent';
import { PrompterView, resolveDisplayTranscriptParts } from './PrompterView';
import { REMOTE_AUTO_SPEED_BUTTON_CLASS } from './RemoteControllerView';

describe('M2-UI components, 3-theme styles, and store preset sync', () => {
  beforeEach(() => {
    memStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps remote auto-speed buttons at a compact 44x44px touch target', () => {
    expect(REMOTE_AUTO_SPEED_BUTTON_CLASS).toContain('h-11 w-11');
    expect(REMOTE_AUTO_SPEED_BUTTON_CLASS).toContain('shrink-0');
    expect(REMOTE_AUTO_SPEED_BUTTON_CLASS).toContain('items-center justify-center');
  });

  it('renders EyeLineReadingBand soft band and pure 4-state status dot across all 4 states & 3 themes', () => {
    for (const themeKey of ['obsidian', 'pure-black', 'contrast-yellow'] as const) {
      for (const state of [
        'tracking',
        'waiting',
        'catching',
        'reconnecting',
      ] as const) {
        const html = renderToStaticMarkup(
          <EyeLineReadingBand
            guideLinePosition={34}
            lineHeightPx={83.2}
            showReadingGuide={true}
            trackingState={state}
            themeKey={themeKey}
          />
        );
        expect(html).toContain('data-testid="reading-guide-band"');
        expect(html).toContain('data-testid="tracking-status-dot"');
        expect(html).toContain(`data-tracking-state="${state}"`);
        expect(html).toContain('class="sr-only" role="status" aria-live="polite"');
      }
    }

    // Status dot clears left chevron on <640px mobile viewports
    const mobileClearanceHtml = renderToStaticMarkup(
      <EyeLineReadingBand
        guideLinePosition={32}
        lineHeightPx={80}
        showReadingGuide={true}
        trackingState="tracking"
        themeKey="obsidian"
      />
    );
    expect(mobileClearanceHtml).toContain('left-7');
    expect(mobileClearanceHtml).toContain('sm:left-8');

    // Invalid / prototype-polluting theme keys safely fall back to obsidian without throwing
    expect(getPrompterThemeStyle('invalid-theme')).toBe(PROMPTER_THEME_STYLES.obsidian);
    expect(getPrompterThemeStyle('__proto__')).toBe(PROMPTER_THEME_STYLES.obsidian);
    expect(getPrompterThemeStyle('constructor')).toBe(PROMPTER_THEME_STYLES.obsidian);
    expect(getPrompterThemeStyle(undefined)).toBe(PROMPTER_THEME_STYLES.obsidian);
    expect(() =>
      renderToStaticMarkup(
        <EyeLineReadingBand
          guideLinePosition={32}
          lineHeightPx={80}
          showReadingGuide={true}
          trackingState="tracking"
          themeKey={'nonexistent' as 'obsidian'}
        />
      )
    ).not.toThrow();

    // Status dot remains visible even when showReadingGuide is turned off
    const dotOnlyHtml = renderToStaticMarkup(
      <EyeLineReadingBand
        guideLinePosition={32}
        lineHeightPx={80}
        showReadingGuide={false}
        trackingState="waiting"
        themeKey="obsidian"
      />
    );
    expect(dotOnlyHtml).not.toContain('data-testid="reading-guide-band"');
    expect(dotOnlyHtml).toContain('data-testid="tracking-status-dot"');
    expect(dotOnlyHtml).toContain('data-tracking-state="waiting"');
  });

  it('renders PrompterScriptContent 3-tier focus while preserving M0 data-token-index and data-active attributes', () => {
    const parsed = parseScript('歡迎大家回到發布會，接下來介紹全新語音跟隨！');
    const targetMap = new Map<string, number>();
    for (const p of parsed.paragraphs) {
      for (const s of p.segments) {
        if (s.speakableStart !== undefined) {
          targetMap.set(s.id, s.speakableStart);
        }
      }
    }
    const segRefs = { current: new Map<string, HTMLSpanElement>() };

    const html = renderToStaticMarkup(
      <PrompterScriptContent
        parsed={parsed}
        segmentTargetIndex={targetMap}
        cursor={2}
        dimReadText={true}
        theme={PROMPTER_THEME_STYLES.obsidian}
        fontSize={52}
        lineHeight={1.6}
        contentWidth={75}
        guideLinePosition={34}
        mirrorTransform="scaleX(-1)"
        segRefs={segRefs}
        onJumpToToken={() => {}}
      />
    );

    expect(html).toContain('scaleX(-1)');
    expect(html).toContain('data-token-index="0"');
    expect(html).toContain('data-token-index="2"');
    // Only the exact cursor token (index 2) carries data-active="true" (100% M0 backward-compatible)
    expect(html.match(/data-active="true"/g)).toHaveLength(1);
    expect(html).toContain('data-token-index="2" data-active="true" data-focus-tier="current"');
    // Tokens 0..1 are read, tokens 2..5 are current phrase, tokens 6..8 are next pre-read clause
    expect(html).toContain('data-token-index="0" data-active="false" data-focus-tier="read"');
    expect(html).toContain('data-token-index="3" data-active="false" data-focus-tier="current"');
    expect(html).toContain('data-token-index="6" data-active="false" data-focus-tier="next"');

    // Current focus pill must use zero-width inset ring/shadow (no border / px-1 horizontal growth)
    expect(html).not.toMatch(/class="[^"]*\b(px-1|pl-1|pr-1|border-y|border-l|border-r)\b[^"]*"[^>]*data-focus-tier="current"/);
    expect(html).not.toContain('border-cyan-400/45');
    expect(html).toContain('--fp-pill-ring');
  });

  it('preserves finalized transcript display during interim-only ASR events', () => {
    // Final + interim combined event sets both solid final and italic interim
    expect(
      resolveDisplayTranscriptParts(
        {
          finalTranscript: '各位觀眾朋友大家好',
          interimTranscript: '歡迎來到今天的節目',
          combinedTranscript: '各位觀眾朋友大家好 歡迎來到今天的節目',
          isFinal: true,
        },
        ''
      )
    ).toEqual({
      finalText: '各位觀眾朋友大家好',
      interimText: '歡迎來到今天的節目',
    });

    // Interim-only event (empty finalTranscript) strips trailing interim from combinedTranscript
    expect(
      resolveDisplayTranscriptParts(
        {
          finalTranscript: '',
          interimTranscript: '歡迎來到今天的節目',
          combinedTranscript: '各位觀眾朋友大家好 歡迎來到今天的節目',
          isFinal: false,
        },
        ''
      )
    ).toEqual({
      finalText: '各位觀眾朋友大家好',
      interimText: '歡迎來到今天的節目',
    });

    // Interim-only event where combined equals interim retains previous finalized line
    expect(
      resolveDisplayTranscriptParts(
        {
          finalTranscript: '',
          interimTranscript: '正在辨識中',
          combinedTranscript: '正在辨識中',
          isFinal: false,
        },
        '上一句已確認'
      )
    ).toEqual({
      finalText: '上一句已確認',
      interimText: '正在辨識中',
    });

    // Final-only event updates final and clears interim
    expect(
      resolveDisplayTranscriptParts(
        {
          finalTranscript: '',
          interimTranscript: '',
          combinedTranscript: '已完整確認的句子',
          isFinal: true,
        },
        '舊句子'
      )
    ).toEqual({
      finalText: '已完整確認的句子',
      interimText: '',
    });
  });

  it('renders PrompterView with follow-preset capsule, reading band, status dot, and iPad honest feedback pulse when on Apple mobile', () => {
    useTeleprompterStore.getState().resetSettings();

    // Desktop default render
    const desktopHtml = renderToStaticMarkup(<PrompterView onExit={() => {}} />);
    expect(desktopHtml).toContain('data-testid="prompter-scroll-container"');
    expect(desktopHtml).toContain('data-testid="follow-preset-capsule"');
    expect(desktopHtml).toContain('data-follow-preset="standard"');
    expect(desktopHtml).toContain('data-testid="follow-preset-gentle"');
    expect(desktopHtml).toContain('data-testid="follow-preset-standard"');
    expect(desktopHtml).toContain('data-testid="follow-preset-responsive"');
    expect(desktopHtml).toContain('data-testid="tracking-status-dot"');
    expect(desktopHtml).toContain('data-testid="desktop-vu-meter"');
    expect(desktopHtml).not.toContain('data-testid="apple-speech-pulse"');

    // iPadOS Safari native Web Speech render -> honest single-dot pulse replaces 10-bar VU meter
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
      platform: 'iPad',
      maxTouchPoints: 5,
    });
    const ipadHtml = renderToStaticMarkup(<PrompterView onExit={() => {}} />);
    expect(ipadHtml).toContain('data-testid="apple-speech-pulse"');
    expect(ipadHtml).not.toContain('data-testid="desktop-vu-meter"');
  });

  it('distinguishes blank outer stage margin from clickable script spans for cleanMode double-click toggle', () => {
    const fakeBlankDiv = {
      closest: () => null,
    } as unknown as EventTarget;
    const fakeWordSpan = {
      closest: (sel: string) => (sel.includes('span') ? {} : null),
    } as unknown as EventTarget;

    expect(isStageBlankMarginTarget(fakeBlankDiv)).toBe(true);
    expect(isStageBlankMarginTarget(fakeWordSpan)).toBe(false);
    expect(isStageBlankMarginTarget(null)).toBe(false);
  });

  it('links store followPreset switching to preset parameters while allowing unrestricted manual slider tweaks', () => {
    const store = useTeleprompterStore.getState();
    store.resetSettings();

    expect(useTeleprompterStore.getState().settings.followPreset).toBe('standard');
    expect(useTeleprompterStore.getState().settings.scrollLeadLines).toBe(1.0);
    expect(useTeleprompterStore.getState().settings.sensitivity).toBe('balanced');

    // Switch to gentle preset
    store.updateSettings({ followPreset: 'gentle' });
    expect(useTeleprompterStore.getState().settings.followPreset).toBe('gentle');
    expect(useTeleprompterStore.getState().settings.scrollLeadLines).toBe(1.25);
    expect(useTeleprompterStore.getState().settings.sensitivity).toBe('strict');

    // Manual detail slider tweak in SettingsDrawer or RemoteController is preserved unblocked
    store.updateSettings({ scrollLeadLines: 1.75 });
    expect(useTeleprompterStore.getState().settings.followPreset).toBe('gentle');
    expect(useTeleprompterStore.getState().settings.scrollLeadLines).toBe(1.75);

    // Switch to responsive preset
    store.updateSettings({ followPreset: 'responsive' });
    expect(useTeleprompterStore.getState().settings.followPreset).toBe('responsive');
    expect(useTeleprompterStore.getState().settings.scrollLeadLines).toBe(0.75);
    expect(useTeleprompterStore.getState().settings.sensitivity).toBe('relaxed');

    store.resetSettings();
  });
});
