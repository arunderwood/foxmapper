/**
 * The start screen: name a hunt, give its frequency, and create it on the relay.
 *
 * The one screen that needs a signal. Creating a hunt is the only act that must reach the server
 * before it means anything; joining one, and everything after, is local first.
 */
import { track } from '../analytics/posthog.js';
import { el } from './dom.js';
import { landingField, landingScreen } from './landing.js';

export function startScreen(apiOrigin: string): HTMLElement {
  // The relay caps these and 400s past them; without a bound here the first a hunter learns of
  // the limit is a failed hunt creation. Matches the caps in server/src/routes/hunts.rs.
  const label = el('input', {
    id: 'new-label',
    type: 'text',
    placeholder: 'Saturday fox',
    maxlength: '128',
    'data-testid': 'new-label',
  });
  const frequency = el('input', {
    id: 'new-frequency',
    type: 'text',
    placeholder: '146.52',
    maxlength: '64',
    'data-testid': 'new-frequency',
  });
  const create = el(
    'button',
    { type: 'submit', class: 'primary', 'data-testid': 'create-hunt' },
    'Start a hunt',
  );
  // Failure has a home inside the card, next to the button that caused it, rather than as an
  // orphan below the screen. Hidden until there is something to say.
  const status = el('p', { class: 'notice', 'data-testid': 'create-status', hidden: true });

  const form = el(
    'form',
    { class: 'landing-form', 'data-testid': 'create-form' },
    landingField('Name your new hunt', label, 'new-label'),
    landingField('Frequency', frequency, 'new-frequency'),
    create,
    status,
  );

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void (async () => {
      status.hidden = true;
      create.toggleAttribute('disabled', true);
      try {
        const response = await fetch(`${apiOrigin}/api/hunts`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            target: { frequency: frequency.value, label: label.value || 'Fox hunt' },
          }),
        });
        const hunt = (await response.json()) as { code: string };
        track('hunt_created');
        window.location.href = `/h/${hunt.code}`;
      } catch {
        create.toggleAttribute('disabled', false);
        status.textContent =
          'Could not reach the server. Starting a hunt needs a signal; joining one does not.';
        status.hidden = false;
      }
    })();
  });

  return landingScreen({ testid: 'start-screen', kicker: 'Starting a new hunt', form });
}
