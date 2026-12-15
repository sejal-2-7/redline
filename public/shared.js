// State and small components shared by several views.
import { h } from './dom.js';

/** Who the server says is using it (set at start-up). */
export const session = { user: '' };

/** @type {Record<string, string>} */
const STATE_LABELS = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  pending: 'Awaiting review',
  open: 'Open',
  merged: 'Merged',
  abandoned: 'Abandoned',
  approve: 'Approved',
  request_changes: 'Requested changes',
  comment: 'Commented',
};

/** @param {string} state */
export function badge(state) {
  return h('span', { class: `badge badge-${state}` }, STATE_LABELS[state] ?? state);
}

/** @param {unknown} err */
export function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}
