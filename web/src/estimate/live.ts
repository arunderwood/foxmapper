/**
 * The estimate kept in step with the log (006 FR-019): a new request whenever the log changed,
 * and nothing on a position tick. The worker is created the first time it is needed and exists
 * only while the estimate is on (FR-031).
 */
import { captureError } from '../analytics/posthog.js';
import type { FoldResult } from '../log/fold.js';
import type { Log } from '../log/types.js';
import { EstimateClient } from './client.js';
import type { EstimateResult } from './types.js';

export class LiveEstimate {
  #client: EstimateClient | undefined;
  #result: EstimateResult | undefined;
  /** The log the last request was made from: a position tick must not re-run the estimate. */
  #requestedFor: Log | undefined;
  #onChange: () => void;

  constructor(onChange: () => void) {
    this.#onChange = onChange;
  }

  get result(): EstimateResult | undefined {
    return this.#result;
  }

  update(log: Log, active: FoldResult['active']): void {
    this.#client ??= new EstimateClient({
      onResult: (result) => {
        this.#result = result;
        this.#onChange();
      },
      // The last region stays on screen: a failed update is not a reason to draw nothing (FR-020).
      onError: (error) => captureError(error),
    });
    if (log !== this.#requestedFor) {
      this.#requestedFor = log;
      this.#client.request(active);
    }
  }

  /** Off, or the hunt view is gone: no worker, no region, no warnings (006 FR-031). */
  stop(): void {
    this.#client?.dispose();
    this.#client = undefined;
    this.#result = undefined;
    this.#requestedFor = undefined;
  }
}
