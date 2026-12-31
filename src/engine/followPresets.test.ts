import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FOLLOW_PRESET,
  FOLLOW_PRESETS,
  FOLLOW_PRESET_ORDER,
  getFollowPresetConfig,
  getFollowPresetDampingConfig,
  getFollowPresetSettingsPatch,
  isFollowPreset,
} from './followPresets';
import {
  commitDomScrollTop,
  createScrollControllerState,
  stepVoiceScroll,
  syncVirtualScrollTop,
} from './scrollController';

function measureSingleLine95SettleMs(
  preset: 'gentle' | 'standard' | 'responsive',
  fps: 60 | 120
): number {
  const lineHeightPx = 80;
  const dt = 1 / fps;
  const damping = getFollowPresetDampingConfig(preset);
  const state = createScrollControllerState(0);
  syncVirtualScrollTop(state, 0);

  let domScrollTop = 0;
  let elapsedMs = 0;

  for (let frame = 0; frame < fps * 2; frame++) {
    elapsedMs += dt * 1000;
    const step = stepVoiceScroll(state, {
      desiredScroll: lineHeightPx,
      actualScrollTop: domScrollTop,
      maxScrollTop: 2000,
      dt,
      lineHeightPx,
      config: damping,
    });
    if (step.moved) {
      domScrollTop = step.nextScrollTop;
      commitDomScrollTop(state, domScrollTop);
    }
    if (Math.abs(lineHeightPx - domScrollTop) / lineHeightPx < 0.05) {
      return elapsedMs;
    }
  }

  return Infinity;
}

describe('followPresets', () => {
  it('defines gentle, standard (default), and responsive parameter profiles matching UX spec', () => {
    expect(DEFAULT_FOLLOW_PRESET).toBe('standard');
    expect(FOLLOW_PRESET_ORDER).toEqual(['gentle', 'standard', 'responsive']);

    const gentle = getFollowPresetConfig('gentle');
    const standard = getFollowPresetConfig('standard');
    const responsive = getFollowPresetConfig('responsive');

    // Lead lines match prototype table (1.25 / 1.0 / 0.75)
    expect(gentle.scrollLeadLines).toBe(1.25);
    expect(standard.scrollLeadLines).toBe(1.0);
    expect(responsive.scrollLeadLines).toBe(0.75);

    // Alignment profiles match prototype table (strict / balanced / relaxed)
    expect(gentle.sensitivity).toBe('strict');
    expect(standard.sensitivity).toBe('balanced');
    expect(responsive.sensitivity).toBe('relaxed');

    // Silence-to-amber waiting timeouts match prototype table (2800 / 2000 / 1500 ms)
    expect(gentle.waitingAfterMs).toBe(2800);
    expect(standard.waitingAfterMs).toBe(2000);
    expect(responsive.waitingAfterMs).toBe(1500);

    // Stiffness k_base & k_boost scale monotonically across presets
    expect(gentle.baseStiffness).toBeLessThan(standard.baseStiffness);
    expect(standard.baseStiffness).toBeLessThan(responsive.baseStiffness);
    expect(gentle.boostStiffness).toBeLessThan(standard.boostStiffness);
    expect(standard.boostStiffness).toBeLessThan(responsive.boostStiffness);
    expect(FOLLOW_PRESETS.gentle.boostStartLines).toBe(1.5);
    expect(FOLLOW_PRESETS.standard.boostStartLines).toBe(1.5);
    expect(FOLLOW_PRESETS.responsive.boostStartLines).toBe(1.5);
  });

  it('guarantees default standard preset satisfies <= 200ms 95% single-line convergence KPI at 60fps & 120fps', () => {
    for (const fps of [60, 120] as const) {
      const gentleMs = measureSingleLine95SettleMs('gentle', fps);
      const standardMs = measureSingleLine95SettleMs('standard', fps);
      const responsiveMs = measureSingleLine95SettleMs('responsive', fps);

      expect(standardMs).toBeLessThanOrEqual(200.5);
      expect(responsiveMs).toBeLessThan(standardMs);
      expect(gentleMs).toBeGreaterThan(standardMs);
    }
  });

  it('produces settings patches and safely falls back to standard for unknown preset values', () => {
    expect(isFollowPreset('gentle')).toBe(true);
    expect(isFollowPreset('standard')).toBe(true);
    expect(isFollowPreset('responsive')).toBe(true);
    expect(isFollowPreset('legacy-unknown')).toBe(false);
    expect(getFollowPresetConfig(undefined).id).toBe('standard');

    expect(getFollowPresetSettingsPatch('gentle')).toEqual({
      followPreset: 'gentle',
      scrollLeadLines: 1.25,
      sensitivity: 'strict',
    });
    expect(getFollowPresetSettingsPatch('responsive')).toEqual({
      followPreset: 'responsive',
      scrollLeadLines: 0.75,
      sensitivity: 'relaxed',
    });
  });
});
