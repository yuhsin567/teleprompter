import type {
  AlignmentSensitivity,
  FollowPreset,
  PrompterSettings,
} from '../types/teleprompter';
import type { ScrollDampingConfig } from './scrollController';

export interface FollowPresetConfig {
  readonly id: FollowPreset;
  readonly label: string;
  readonly description: string;
  /** Eye-line lookahead lead in lines (1.25 / 1.0 / 0.75) */
  readonly scrollLeadLines: number;
  /** Base exponential scroll stiffness k_base (1/s); standard=15 satisfies <=200ms 95% settle KPI */
  readonly baseStiffness: number;
  /** Large-lag boosted stiffness k_boost (1/s) above 1.5 lines */
  readonly boostStiffness: number;
  /** Distance multiple of lineHeightPx where boost begins */
  readonly boostStartLines: number;
  /** Distance multiple of lineHeightPx where full boost is reached */
  readonly boostFullLines: number;
  /** Sub-pixel settle deadband (px) */
  readonly deadbandPx: number;
  /** Dual-track alignment profile preference */
  readonly sensitivity: AlignmentSensitivity;
  /** Silence duration (ms) before transitioning status indicator from tracking -> waiting */
  readonly waitingAfterMs: number;
}

export const DEFAULT_FOLLOW_PRESET: FollowPreset = 'standard';

export const FOLLOW_PRESET_ORDER: readonly FollowPreset[] = Object.freeze([
  'gentle',
  'standard',
  'responsive',
]);

export const FOLLOW_PRESETS: Readonly<Record<FollowPreset, Readonly<FollowPresetConfig>>> =
  Object.freeze({
    gentle: Object.freeze({
      id: 'gentle',
      label: '柔和',
      description: '穩重演講、訪談慢講、強平滑防晃',
      scrollLeadLines: 1.25,
      baseStiffness: 10.5,
      boostStiffness: 15.0,
      boostStartLines: 1.5,
      boostFullLines: 3.0,
      deadbandPx: 0.9,
      sensitivity: 'strict',
      waitingAfterMs: 2800,
    }),
    standard: Object.freeze({
      id: 'standard',
      label: '標準',
      description: '一般簡報、口播與多機錄影預設',
      scrollLeadLines: 1.0,
      baseStiffness: 15.0,
      boostStiffness: 20.0,
      boostStartLines: 1.5,
      boostFullLines: 3.0,
      deadbandPx: 0.6,
      sensitivity: 'balanced',
      waitingAfterMs: 2000,
    }),
    responsive: Object.freeze({
      id: 'responsive',
      label: '靈敏',
      description: '快節奏新聞／帶貨、頻繁跳句',
      scrollLeadLines: 0.75,
      baseStiffness: 18.0,
      boostStiffness: 22.0,
      boostStartLines: 1.5,
      boostFullLines: 3.0,
      deadbandPx: 0.5,
      sensitivity: 'relaxed',
      waitingAfterMs: 1500,
    }),
  });

export function isFollowPreset(value: unknown): value is FollowPreset {
  return value === 'gentle' || value === 'standard' || value === 'responsive';
}

export function getFollowPresetConfig(
  preset?: FollowPreset | null
): Readonly<FollowPresetConfig> {
  if (preset && isFollowPreset(preset)) {
    return FOLLOW_PRESETS[preset];
  }
  return FOLLOW_PRESETS[DEFAULT_FOLLOW_PRESET];
}

export function getFollowPresetDampingConfig(
  preset?: FollowPreset | null
): ScrollDampingConfig {
  const cfg = getFollowPresetConfig(preset);
  return {
    baseStiffness: cfg.baseStiffness,
    boostStiffness: cfg.boostStiffness,
    boostStartLines: cfg.boostStartLines,
    boostFullLines: cfg.boostFullLines,
    deadbandPx: cfg.deadbandPx,
  };
}

export function getFollowPresetSettingsPatch(
  preset: FollowPreset
): Pick<PrompterSettings, 'followPreset' | 'scrollLeadLines' | 'sensitivity'> {
  const cfg = getFollowPresetConfig(preset);
  return {
    followPreset: cfg.id,
    scrollLeadLines: cfg.scrollLeadLines,
    sensitivity: cfg.sensitivity,
  };
}
