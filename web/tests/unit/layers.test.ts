/**
 * Rendering rules per data-model.md § Rendering.
 *
 * These are the constitution's visible surface: a relayed report that renders as first-hand, or a
 * null report that implies a direction, is Principle I failing where a hunter can act on it.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { bearingDetailLine, render } from '../../src/map/layers.js';
import { fold } from '../../src/log/fold.js';
import { toLog } from '../../src/log/gset.js';
import { colourFor } from '../../src/log/colour.js';
import type { Report } from '../../src/log/types.js';
import { logArb, observationReportArb } from './arbitraries.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function base(id: string, kind: Report['kind']): Report {
  return {
    v: 1,
    id,
    hunt_code: 'quiet-fox-8821-h7k2',
    kind,
    observer: { callsign: 'KI7XYZ' },
    position: { lat: 48.7519, lon: -122.4787 },
    position_source: 'measured',
    observed_at: 1_784_092_800_000,
    clock_offset_ms: 0,
    entered_by: { participant_id: A, callsign: 'KI7XYZ' },
    payload: {},
  } as Report;
}

const bearing = (id: string): Report => ({
  ...base(id, 'bearing'),
  kind: 'bearing',
  payload: {
    heading_true: 271.4,
    heading_magnetic: 256.2,
    declination: 15.2,
    wmm_epoch: 'WMM2025',
    confidence_q: 4,
    max_range_r: 3,
  },
});

const renderOf = (reports: Report[]) => render(fold(toLog(reports)));

describe('each kind renders as its rule says', () => {
  it('a bearing is a bounded sector', () => {
    const { wedges, markers } = renderOf([bearing('a')]);
    expect(wedges.features).toHaveLength(1);
    expect(markers.features).toHaveLength(0);
    expect(wedges.features[0]!.geometry.type).toBe('Polygon');
  });

  it('omni, null and fix are markers that imply no direction', () => {
    // A marker at a position and nothing more: no arrow, no cone, no circle. Interpreting how
    // much ground a null report kills is fusion, and there is no fusion.
    for (const kind of ['omni', 'null', 'fix'] as const) {
      const report =
        kind === 'omni'
          ? ({ ...base('a', 'omni'), kind, payload: { strength_s: 5 } } as Report)
          : base('a', kind);
      const { wedges, markers } = renderOf([report]);

      expect(wedges.features).toHaveLength(0);
      expect(markers.features).toHaveLength(1);
      expect(markers.features[0]!.geometry.type).toBe('Point');
      // Nothing directional reaches the renderer for these kinds.
      expect(JSON.stringify(markers.features[0]!.properties)).not.toMatch(/heading|bearing/i);
    }
  });

  it('omni and null are distinguishable from each other', () => {
    const omni = { ...base('a', 'omni'), kind: 'omni', payload: { strength_s: 5 } } as Report;
    const heardNothing = base('b', 'null');
    const { markers } = renderOf([omni, heardNothing]);

    const kinds = markers.features.map((f) => f.properties.kind).sort();
    expect(kinds).toEqual(['null', 'omni']);
    // Strength is legible on an omni report and absent on a null one — silence is not "strength
    // zero" in the domain, even though it is s=0 on the wire.
    const nullFeature = markers.features.find((f) => f.properties.kind === 'null')!;
    expect(nullFeature.properties.strength).toBeUndefined();
    expect(markers.features.find((f) => f.properties.kind === 'omni')!.properties.strength).toBe(5);
  });

  describe('what the map draws beside a report', () => {
    const twin = (id: string): Report => ({
      ...bearing(id),
      entered_by: { participant_id: B, callsign: 'KI7XYZ' },
    });
    const relayed = (id: string): Report => ({
      ...bearing(id),
      observer: { callsign: 'KI7XYZ' },
      entered_by: { participant_id: B, callsign: 'W7NET' },
    });

    it('names the observer on a bearing, not just on a marker', () => {
      // FR-012/FR-002b: the wedge layer had no text at all, so the feature's own label was
      // computed and dropped — leaving the headline report kind identified by colour alone.
      const { wedges } = renderOf([bearing('a')]);
      expect(wedges.features[0]!.properties.map_label).toBe('KI7XYZ');
    });

    it('marks a relayed report and names the operator who typed it', () => {
      // FR-012b. Not in a tooltip: this is the text the primary view draws.
      const { wedges } = renderOf([relayed('a')]);
      const properties = wedges.features[0]!.properties;
      expect(properties.relayed).toBe(true);
      expect(properties.map_label).toBe('KI7XYZ\nvia W7NET');
    });

    it('does not suffix a relayed report, even when the callsign is ambiguous', () => {
      // The regression that mattered: two KI7XYZs make the callsign ambiguous, and the relayed
      // report was rendered with net control's suffix — a claim the radio never made.
      const { wedges } = renderOf([bearing('a'), twin('b'), relayed('c')]);
      const relayedFeature = wedges.features.find((f) => f.properties.relayed)!;
      expect(relayedFeature.properties.label).toBe('KI7XYZ');
      expect(relayedFeature.properties.map_label).not.toContain('·');

      // ...while the two who really are distinct still get theirs.
      const selfLabels = wedges.features
        .filter((f) => !f.properties.relayed)
        .map((f) => f.properties.label)
        .sort();
      expect(selfLabels).toEqual(['KI7XYZ ·11', 'KI7XYZ ·22']);
    });

    it('carries placed on the feature but keeps it out of the map label', () => {
      // Feedback round 3: with hand-placement a normal entry method, "set by hand" under
      // every such report drowned the caveat that matters more (the voice hop). The fact
      // still travels on the feature — the detail popup says it — but the primary view's
      // label stays the callsign.
      const placed: Report = { ...bearing('a'), position_source: 'placed' };
      const feature = renderOf([placed]).wedges.features[0]!;
      expect(feature.properties.placed).toBe(true);
      expect(feature.properties.map_label).toBe('KI7XYZ');
    });

    it('keeps the voice hop in the label even on a placed report', () => {
      const both: Report = { ...relayed('a'), position_source: 'placed' };
      const feature = renderOf([both]).wedges.features[0]!;
      expect(feature.properties.placed).toBe(true);
      expect(feature.properties.map_label).toBe('KI7XYZ\nvia W7NET');
    });
  });

  it('never renders a retraction', async () => {
    await fc.assert(
      fc.property(logArb, (reports) => {
        const { wedges, markers } = renderOf(reports);
        for (const f of [...wedges.features, ...markers.features]) {
          expect(f.properties.kind).not.toBe('retraction');
        }
      }),
    );
  });

  it('never renders a retracted report', () => {
    const retraction: Report = {
      ...base('r', 'retraction'),
      kind: 'retraction',
      payload: { retracts_id: 'a' },
    };
    const { wedges, markers } = renderOf([bearing('a'), retraction]);
    expect([...wedges.features, ...markers.features]).toHaveLength(0);
  });
});

describe('provenance is in the primary view, not a tooltip', () => {
  it('a relayed report is marked and names the entering operator', () => {
    // FR-012b. A voice hop is where error enters, and the map must say so.
    const relayed: Report = {
      ...bearing('a'),
      observer: { callsign: 'W7ABC' },
      entered_by: { participant_id: B, callsign: 'W7NET' },
    };
    const props = renderOf([relayed]).wedges.features[0]!.properties;

    expect(props.relayed).toBe(true);
    expect(props.entered_by).toBe('W7NET');
    // The observation is attributed to the observer, never to the operator who typed it (SC-011).
    expect(props.label).toBe('W7ABC');
    expect(props.colour).toBe(colourFor('W7ABC'));
  });

  it('net control relaying their own observation is not marked relayed', () => {
    // Falls out of deriving `relayed` from the two callsigns, with no special case in the code.
    const own: Report = {
      ...bearing('a'),
      observer: { callsign: 'W7NET' },
      entered_by: { participant_id: B, callsign: 'W7NET' },
    };
    expect(renderOf([own]).wedges.features[0]!.properties.relayed).toBe(false);
  });

  it('every rendered report carries its observer callsign and colour', async () => {
    await fc.assert(
      fc.property(fc.array(observationReportArb, { maxLength: 8 }), (reports) => {
        const unique = [...new Map(reports.map((r) => [r.id, r])).values()];
        const { wedges, markers } = renderOf(unique);
        for (const f of [...wedges.features, ...markers.features]) {
          expect(f.properties.label.length).toBeGreaterThan(0);
          expect(f.properties.colour).toMatch(/^#[0-9a-f]{6}$/);
        }
      }),
    );
  });

  it('a placed position is distinguishable from a measured one', () => {
    const placed: Report = { ...base('a', 'fix'), position_source: 'placed' };
    expect(renderOf([placed]).markers.features[0]!.properties.placed).toBe(true);
    expect(renderOf([base('b', 'fix')]).markers.features[0]!.properties.placed).toBe(false);
  });

  it('shows the collision suffix only when two participants share a callsign', () => {
    const mine = base('a', 'fix');
    const theirs: Report = {
      ...base('b', 'fix'),
      entered_by: { participant_id: B, callsign: 'KI7XYZ' },
    };

    expect(renderOf([mine]).markers.features[0]!.properties.label).toBe('KI7XYZ');
    const labels = renderOf([mine, theirs])
      .markers.features.map((f) => f.properties.label)
      .sort();
    expect(labels).toEqual(['KI7XYZ ·11', 'KI7XYZ ·22']);
  });
});

describe('time is shown with its caveat', () => {
  it('an unmeasured clock is flagged as unknown, not as correct', () => {
    // null is not zero. Rendering an unmeasured clock as accurate would be the map lying to
    // exactly the people who cannot tell.
    const props = renderOf([{ ...base('a', 'fix'), clock_offset_ms: null }]).markers.features[0]!
      .properties;
    expect(props.clock_unknown).toBe(true);
    expect(props.clock_suspect).toBe(false);
    expect(props.display_at).toBe(props.observed_at);
  });

  it('a known-bad clock is flagged and corrected for display only', () => {
    const skew = 5 * 60 * 1_000;
    const props = renderOf([{ ...base('a', 'fix'), clock_offset_ms: skew }]).markers.features[0]!
      .properties;
    expect(props.clock_suspect).toBe(true);
    // The reported time survives untouched; the correction sits beside it.
    expect(props.observed_at).toBe(1_784_092_800_000);
    expect(props.display_at).toBe(1_784_092_800_000 - skew);
  });

  it('a measured, good clock is neither unknown nor suspect', () => {
    const props = renderOf([base('a', 'fix')]).markers.features[0]!.properties;
    expect(props.clock_unknown).toBe(false);
    expect(props.clock_suspect).toBe(false);
  });
});

describe('rendering is age-neutral', () => {
  it('shifting every timestamp changes nothing but the times shown', async () => {
    // FR-012a: no fading, no ranking, no filtering. An old report is evidence, not noise.
    await fc.assert(
      fc.property(
        fc.array(observationReportArb, { maxLength: 6 }),
        fc.integer({ min: -1e9, max: 1e9 }),
        (reports, shift) => {
          const unique = [...new Map(reports.map((r) => [r.id, r])).values()];
          const before = renderOf(unique);
          const after = renderOf(unique.map((r) => ({ ...r, observed_at: r.observed_at + shift })));

          expect(after.wedges.features.length).toBe(before.wedges.features.length);
          expect(after.markers.features.length).toBe(before.markers.features.length);
        },
      ),
    );
  });

  it('renders identically on two devices holding the same log', async () => {
    // Principle IV, stated as a render property: the map is a fold, computed identically from the
    // same log everywhere.
    await fc.assert(
      fc.property(logArb, (reports) => {
        const one = renderOf(reports);
        const other = renderOf([...reports].reverse());
        const ids = (r: ReturnType<typeof renderOf>) =>
          [...r.wedges.features, ...r.markers.features].map((f) => f.properties.report_id).sort();
        expect(ids(one)).toEqual(ids(other));
      }),
    );
  });
});

describe('the popup heading line (005 FR-010)', () => {
  it('shows both frames, each labeled, whole degrees', () => {
    expect(bearingDetailLine(235.4, 219.9)).toBe('Bearing 235° true (220° on a magnetic compass)');
  });

  it('folds rounding at north — 359.6 reads 0°, never 360°', () => {
    expect(bearingDetailLine(359.6, 344.1)).toBe('Bearing 0° true (344° on a magnetic compass)');
  });

  it('carries the stored heading pair onto the wedge feature for the popup to read', () => {
    // The popup renders the payload's numbers, not a recomputation — one report, one rendering,
    // on every client (Principle IV).
    const report = {
      v: 1,
      id: '11111111-1111-4111-8111-111111111111',
      hunt_code: 'quiet-fox-8821-h7k2',
      observer: { callsign: 'KI7XYZ' },
      position: { lat: 48.7519, lon: -122.4787 },
      position_source: 'measured',
      observed_at: 1_784_092_800_000,
      clock_offset_ms: null,
      entered_by: { participant_id: '11111111-1111-4111-8111-111111111111', callsign: 'KI7XYZ' },
      kind: 'bearing',
      payload: {
        heading_true: 235.5,
        heading_magnetic: 220,
        declination: 15.5,
        wmm_epoch: 'WMM2025',
        confidence_q: 4,
        max_range_r: 3,
      },
    } as const;
    const { wedges } = render(fold(toLog([report as never])));
    expect(wedges.features[0]!.properties.heading_true).toBe(235.5);
    expect(wedges.features[0]!.properties.heading_magnetic).toBe(220);
  });
});
