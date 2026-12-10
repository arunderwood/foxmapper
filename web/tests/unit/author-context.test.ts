/**
 * Where a report says it came from.
 *
 * Every report is a claim about a place, so the rules for choosing that place are the ones a
 * wrong map grows from: a placed position outranks the fix, no position means no report, and a
 * retraction is never blocked for want of one.
 */
import { describe, expect, it } from 'vitest';
import {
  authorContext,
  currentPosition,
  retractionContext,
  type AuthorState,
} from '../../src/report/author.js';
import type { Report } from '../../src/log/types.js';
import type { PositionState } from '../../src/sensors/position.js';

const NOW = 1_765_000_000_000;
const FIX: PositionState = {
  status: 'ready',
  fix: { lat: 48.75, lon: -122.47, accuracy_m: 12, at: NOW - 1_000 },
};
const PLACED = { lat: 48.8, lon: -122.5 };

function state(overrides: Partial<AuthorState> = {}): AuthorState {
  return {
    huntCode: 'quiet-fox-8821-h7k2',
    identity: { participant_id: '11111111-1111-4111-8111-111111111111', callsign: 'KI7XYZ' },
    device: { status: 'acquiring' },
    placed: undefined,
    clockOffset: null,
    ...overrides,
  };
}

const withdrawn = {
  position: { lat: 47.6, lon: -122.3 },
  position_source: 'measured',
} as unknown as Report;

describe('authorContext', () => {
  it('uses the device fix, marked measured, with its accuracy', () => {
    const context = authorContext(state({ device: FIX }), NOW);
    expect(context).toMatchObject({
      position: { lat: 48.75, lon: -122.47 },
      position_source: 'measured',
      position_accuracy_m: 12,
      observed_at: NOW,
    });
  });

  it('prefers a placed position over the fix, and carries no accuracy for it', () => {
    const context = authorContext(state({ device: FIX, placed: PLACED }), NOW);
    expect(context?.position).toEqual(PLACED);
    expect(context?.position_source).toBe('placed');
    expect(context).not.toHaveProperty('position_accuracy_m');
  });

  it.each<PositionState>([
    { status: 'acquiring' },
    { status: 'denied' },
    { status: 'unavailable' },
  ])('is undefined with no fix and nothing placed ($status)', (device) => {
    expect(authorContext(state({ device }), NOW)).toBeUndefined();
  });

  it('carries the clock offset as measured, including null', () => {
    expect(authorContext(state({ device: FIX, clockOffset: -420 }), NOW)?.clock_offset_ms).toBe(
      -420,
    );
    expect(authorContext(state({ device: FIX }), NOW)?.clock_offset_ms).toBeNull();
  });
});

describe('retractionContext', () => {
  it('uses the retractor’s own position when there is one', () => {
    const context = retractionContext(state({ device: FIX }), withdrawn, NOW);
    expect(context.position).toEqual({ lat: 48.75, lon: -122.47 });
    expect(context.position_source).toBe('measured');
  });

  it('inherits the withdrawn report’s position when this phone has none', () => {
    const context = retractionContext(state(), withdrawn, NOW);
    expect(context.position).toEqual(withdrawn.position);
    expect(context.position_source).toBe(withdrawn.position_source);
    expect(context.observed_at).toBe(NOW);
  });
});

describe('currentPosition', () => {
  it('prefers placed, then the fix, then nothing', () => {
    expect(currentPosition(FIX, PLACED)).toEqual(PLACED);
    expect(currentPosition(FIX, undefined)).toEqual({ lat: 48.75, lon: -122.47 });
    expect(currentPosition({ status: 'denied' }, undefined)).toBeUndefined();
  });
});
