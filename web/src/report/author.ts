/**
 * Authoring a report: the envelope every kind shares.
 *
 * The write path is local-only by construction — this builds a report, store.ts makes it durable,
 * sync.ts sends it whenever it can. Nothing here awaits the network, which is what makes
 * "connectivity loss cannot lose or block a report" a structural property rather than a promise.
 */
import type { ClockOffset } from '../log/clock.js';
import type { Identity } from '../log/identity.js';
import type { Position, PositionSource, Report } from '../log/types.js';
import { FORMAT_VERSION } from '../log/types.js';
import type { PositionState } from '../sensors/position.js';

export interface AuthorContext {
  huntCode: string;
  identity: Identity;
  position: Position;
  position_source: PositionSource;
  /** Advisory only — carried for display, never computed on. */
  position_accuracy_m?: number;
  /** When the observation happened, not when it was typed. */
  observed_at: number;
  /** `null` when this device has never reached the server. Not zero. */
  clock_offset_ms: ClockOffset;
  /**
   * Whose observation it is. Defaults to the entering operator; set it for a relayed report.
   * An observer need not be a participant — a voice-only operator with no phone appears on the
   * map having never joined.
   */
  observerCallsign?: string;
}

export function envelope(context: AuthorContext): Omit<Report, 'kind' | 'payload'> {
  return {
    v: FORMAT_VERSION,
    // 128 random bits, uncoordinated and offline. Never content-derived: two operators relaying
    // one voice call produce reports that may serialize identically, and both must survive.
    id: crypto.randomUUID(),
    hunt_code: context.huntCode,
    observer: { callsign: context.observerCallsign ?? context.identity.callsign },
    position: context.position,
    position_source: context.position_source,
    ...(context.position_accuracy_m !== undefined
      ? { position_accuracy_m: context.position_accuracy_m }
      : {}),
    observed_at: context.observed_at,
    clock_offset_ms: context.clock_offset_ms,
    entered_by: {
      participant_id: context.identity.participant_id,
      callsign: context.identity.callsign,
    },
  };
}

/** What this device knows right now that goes into every report it authors. */
export interface AuthorState {
  huntCode: string;
  identity: Identity;
  /** The device fix, as the sensor last reported it. */
  device: PositionState;
  /** Set by hand on the map. */
  placed: Position | undefined;
  clockOffset: ClockOffset;
}

/**
 * Where this phone is, or undefined when it has no idea.
 *
 * Placed outranks measured: a hunter only places themselves when the phone is wrong or silent,
 * and quietly preferring the fix afterwards would overrule them.
 */
export function currentPosition(
  device: PositionState,
  placed: Position | undefined,
): Position | undefined {
  if (placed) return placed;
  return device.status === 'ready' ? { lat: device.fix.lat, lon: device.fix.lon } : undefined;
}

/**
 * The envelope for a report authored now, or **undefined when this phone has no position**.
 *
 * There is no fallback coordinate. A hand-placed position is a fact the hunter asserted; a device
 * fix is one the phone measured; and when there is neither there is nothing honest to write. A
 * default map centre substituted here and labelled `placed` would tell every other participant
 * that a human had put the report where it sat.
 */
export function authorContext(state: AuthorState, now: number): AuthorContext | undefined {
  const fix = state.device.status === 'ready' ? state.device.fix : undefined;

  const position = state.placed
    ? { position: state.placed, position_source: 'placed' as const }
    : fix
      ? {
          position: { lat: fix.lat, lon: fix.lon },
          position_source: 'measured' as const,
          position_accuracy_m: fix.accuracy_m,
        }
      : undefined;
  if (!position) return undefined;

  return {
    huntCode: state.huntCode,
    identity: state.identity,
    ...position,
    observed_at: now,
    clock_offset_ms: state.clockOffset,
  };
}

/**
 * The envelope for a retraction of `report`.
 *
 * **Withdrawing a wrong report must never be blocked**, least of all by a missing GPS fix — a
 * hunter who knows their bearing is wrong and cannot say so leaves the map drawing a wedge
 * everybody else is about to act on.
 *
 * The format requires a position on every record, and a retraction makes no claim about a place:
 * nothing renders it, because the fold never treats a retraction as an observation. So the
 * retractor's own position is used when there is one, and otherwise the retraction inherits the
 * position of the report it withdraws — a fact already in the log rather than a new invention
 * about where anyone stood.
 */
export function retractionContext(state: AuthorState, report: Report, now: number): AuthorContext {
  return (
    authorContext(state, now) ?? {
      huntCode: state.huntCode,
      identity: state.identity,
      position: report.position,
      position_source: report.position_source,
      observed_at: now,
      clock_offset_ms: state.clockOffset,
    }
  );
}
