import React from 'react';
import { ChevronRight } from 'lucide-react';
import type { PrompterTheme, TrackingState } from '../types/teleprompter';

export interface PrompterThemeStyle {
  bg: string;
  /** Base upcoming unread script text */
  text: string;
  /** Tier 1: low-contrast soft fade for read tokens before cursor */
  readText: string;
  /** Tier 2: bright focal highlight background & text for current word/short-phrase */
  activeBg: string;
  /** Ring color class for non-reflowing single-token focal pill */
  activeBorder: string;
  /** CSS color string for seamless multi-token inset ring (--fp-pill-ring) */
  activeRingColor: string;
  /** Tier 3: subtle pre-read brightening for the next clause ("下一小節") */
  nextText: string;
  /** Soft reading band background & top/bottom border */
  readingBand: string;
  /** Subtle side chevron accent */
  chevron: string;
  /** Theme-matched steady tracking indicator color */
  trackingColorHex: string;
  /** Active pill button style for 3-way follow preset capsule */
  presetActiveBtn: string;
}

export const PROMPTER_THEME_STYLES: Record<PrompterTheme, PrompterThemeStyle> = {
  obsidian: {
    bg: 'bg-[#080a0f]',
    text: 'text-[#cbd5e1]',
    readText: 'text-slate-400/35',
    activeBg: 'bg-cyan-400/20 text-[#cffafe]',
    activeBorder: 'ring-cyan-400/45',
    activeRingColor: 'rgba(34, 211, 238, 0.45)',
    nextText: 'text-[#f8fafc] [text-shadow:0_0_14px_rgba(255,255,255,0.12)]',
    readingBand: 'bg-cyan-400/[0.08] border-cyan-400/30',
    chevron: 'text-cyan-400/75',
    trackingColorHex: '#22d3ee',
    presetActiveBtn: 'bg-cyan-400 text-slate-950 shadow-xs',
  },
  'pure-black': {
    bg: 'bg-black',
    text: 'text-slate-300',
    readText: 'text-neutral-500/40',
    activeBg: 'bg-emerald-400/20 text-[#d1fae5]',
    activeBorder: 'ring-emerald-400/50',
    activeRingColor: 'rgba(52, 211, 153, 0.5)',
    nextText: 'text-white [text-shadow:0_0_14px_rgba(255,255,255,0.14)]',
    readingBand: 'bg-emerald-400/[0.08] border-emerald-400/30',
    chevron: 'text-emerald-400/75',
    trackingColorHex: '#34d399',
    presetActiveBtn: 'bg-emerald-400 text-slate-950 shadow-xs',
  },
  'contrast-yellow': {
    bg: 'bg-[#050500]',
    text: 'text-[#fde68a]',
    readText: 'text-amber-600/40',
    activeBg: 'bg-yellow-400/25 text-white',
    activeBorder: 'ring-yellow-400/55',
    activeRingColor: 'rgba(250, 204, 21, 0.55)',
    nextText: 'text-[#fef9c3] [text-shadow:0_0_14px_rgba(254,249,195,0.16)]',
    readingBand: 'bg-yellow-400/[0.09] border-yellow-400/35',
    chevron: 'text-yellow-400/80',
    trackingColorHex: '#facc15',
    presetActiveBtn: 'bg-yellow-400 text-slate-950 shadow-xs',
  },
};

export function getPrompterThemeStyle(theme?: unknown): PrompterThemeStyle {
  if (
    typeof theme === 'string' &&
    Object.prototype.hasOwnProperty.call(PROMPTER_THEME_STYLES, theme)
  ) {
    return PROMPTER_THEME_STYLES[theme as PrompterTheme];
  }
  return PROMPTER_THEME_STYLES.obsidian;
}

const TRACKING_STATE_SR_LABELS: Record<TrackingState, string> = {
  tracking: '語音跟隨中',
  waiting: '等待語音',
  catching: '追趕重對齊',
  reconnecting: '語音重連中',
};

export interface EyeLineReadingBandProps {
  guideLinePosition: number;
  lineHeightPx: number;
  showReadingGuide: boolean;
  trackingState: TrackingState;
  themeKey: PrompterTheme;
}

/**
 * Eye-line soft reading band + 4-state minimal pure-dot status indicator.
 * MUST always be mounted OUTSIDE `mirrorTransform` so horizontal/vertical beam-splitter
 * mirror flips never invert or shift the reading band or status dot.
 */
export const EyeLineReadingBand: React.FC<EyeLineReadingBandProps> = React.memo(
  ({
    guideLinePosition,
    lineHeightPx,
    showReadingGuide,
    trackingState,
    themeKey,
  }) => {
    const theme = getPrompterThemeStyle(themeKey);
    const bandHeightPx = Math.round(
      Math.max(48, Math.min(220, lineHeightPx * 1.18))
    );

    const bandToneClass =
      trackingState === 'reconnecting'
        ? 'border-rose-400/40 bg-rose-400/[0.06]'
        : trackingState === 'waiting'
        ? 'border-amber-400/35 bg-amber-400/[0.05]'
        : theme.readingBand;

    let dotColor = theme.trackingColorHex;
    let dotShadow = `0 0 12px ${theme.trackingColorHex}`;
    let dotAnimClass = 'fp-dot-tracking';

    if (trackingState === 'waiting') {
      dotColor = '#fbbf24';
      dotShadow = '0 0 14px #fbbf24';
      dotAnimClass = 'fp-dot-waiting';
    } else if (trackingState === 'catching') {
      dotColor = '#38bdf8';
      dotShadow = '0 0 18px #38bdf8';
      dotAnimClass = 'fp-dot-catching';
    } else if (trackingState === 'reconnecting') {
      dotColor = '#fb7185';
      dotShadow = '0 0 14px #fb7185';
      dotAnimClass = 'fp-dot-reconnecting';
    }

    const srLabel =
      TRACKING_STATE_SR_LABELS[trackingState] ?? TRACKING_STATE_SR_LABELS.waiting;

    return (
      <div
        className="pointer-events-none absolute inset-x-0 z-10 flex items-center"
        style={{
          top: `${guideLinePosition}%`,
          transform: 'translateY(-50%)',
        }}
      >
        {showReadingGuide && (
          <>
            <div
              data-testid="reading-guide-band"
              className={`absolute right-3 left-3 rounded-xl border-y transition-colors duration-200 sm:right-4 sm:left-4 ${bandToneClass}`}
              style={{ height: `${bandHeightPx}px` }}
            />
            <div className={`absolute left-1.5 flex items-center ${theme.chevron}`}>
              <ChevronRight className="h-4 w-4 sm:h-5 sm:w-5" strokeWidth={2.5} />
            </div>
            <div
              className={`absolute right-1.5 flex rotate-180 items-center ${theme.chevron}`}
            >
              <ChevronRight className="h-4 w-4 sm:h-5 sm:w-5" strokeWidth={2.5} />
            </div>
          </>
        )}

        {/* Pure dot 4-state minimal indicator (zero visible text to avoid mirror distraction; always visible in normal, cleanMode & MirrorDisplayView) */}
        <span
          data-testid="tracking-status-dot"
          data-tracking-state={trackingState}
          aria-hidden="true"
          className={`absolute left-7 h-2.5 w-2.5 rounded-full transition-[background-color,box-shadow] duration-200 sm:left-8 ${dotAnimClass}`}
          style={{
            backgroundColor: dotColor,
            boxShadow: dotShadow,
          }}
        />
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {srLabel}
        </span>
      </div>
    );
  }
);

EyeLineReadingBand.displayName = 'EyeLineReadingBand';

/**
 * Return true when a mouse/touch event target is on the outer blank margin of the stage
 * (outside script word/cue/chapter/punctuation `<span>` elements and interactive controls),
 * allowing double-click / double-tap to toggle `cleanMode` without conflicting with single-click `jumpToToken`.
 */
export function isStageBlankMarginTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return !el.closest(
    'span, [data-token-index], [data-jump-token], button, input, select, textarea, a'
  );
}
