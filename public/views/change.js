// The change page: header and actions, patch-set tabs, the file list,
// every file's diff with its threads, and the review form.
import { api } from '../api.js';
import { h, loadPref, replace, savePref, timeAgo, toast } from '../dom.js';
import { badge, errorText } from '../shared.js';
import { FileCard, composer, fileAnchor } from './diff-view.js';

/** @typedef {import('./diff-view.js').Thread} Thread */
/** @typedef {import('./diff-view.js').FileDiff} FileDiff */

/** Listeners from the previous change page, removed when a new one renders. */
let pageListeners = new AbortController();

/**
 * @param {HTMLElement} app
 * @param {number} id
 * @param {URLSearchParams} params
 */
export async function renderChange(app, id, params) {
  pageListeners.abort();
  pageListeners = new AbortController();
  const signal = pageListeners.signal;

  /** @type {any} */
  let change = await api.change(id);
  const latest = change.patchSets.length;
  const requested = Number(params.get('ps') ?? latest);
  const psNumber = Number.isInteger(requested) && requested >= 1 && requested <= latest ? requested : latest;
  const ps = change.patchSets[psNumber - 1];
  const diff = await api.diff(id, psNumber);
  /** @type {FileDiff[]} */
  const files = diff.files;
  /** @type {'unified' | 'split'} */
  let view = loadPref('view', 'unified') === 'split' ? 'split' : 'unified';

  /** @type {FileCard[]} */
  let cards = [];
  const header = h('div', { class: 'change-header' });
  const summaryBox = h('div', { class: 'change-summary' });
  const fileList = h('nav', { class: 'file-list', 'aria-label': 'Files in this change' });
  const filesBox = h('div', { class: 'files' });
  const otherBox = h('div', { class: 'other-comments' });
  const reviewBox = h('section', { class: 'review-box', id: 'review' });

  /** @param {string} path @returns {Thread[]} */
  const threadsFor = (path) => change.threads.filter((/** @type {Thread} */ t) => t.root.patchSet === psNumber && t.root.path === path);

  const reload = async () => {
    change = await api.change(id);
    renderHeader();
    renderSummary();
    renderFileList();
    for (const card of cards) {
      card.ctx.canComment = change.status === 'open';
      card.render();
    }
    renderOtherComments();
    renderReviewBox();
  };

  /**
   * A button that asks for a second click before doing something drastic.
   * @param {string} label
   * @param {() => Promise<void>} action
   */
  const confirmButton = (label, action) => {
    let armed = false;
    const btn = h('button', {
      type: 'button',
      onclick: async () => {
        if (!armed) {
          armed = true;
          btn.textContent = `${label}: click again to confirm`;
          btn.classList.add('armed');
          setTimeout(() => {
            armed = false;
            btn.textContent = label;
            btn.classList.remove('armed');
          }, 4000);
          return;
        }
        btn.disabled = true;
        try {
          await action();
        } catch (err) {
          toast(errorText(err), 'error');
          btn.disabled = false;
        }
      },
    }, label);
    return btn;
  };

  /** @param {string} status */
  const setStatus = async (status) => {
    await api.updateChange(id, { status });
    toast(`Change ${status === 'open' ? 'reopened' : status}.`);
    await reload();
  };

  const renderHeader = () => {
    const actions = h('div', { class: 'change-actions' });
    if (change.status === 'open') {
      actions.append(
        h('button', {
          type: 'button',
          title: 'Take a new patch set from the current branch tips',
          onclick: async () => {
            try {
              const updated = await api.newPatchSet(id);
              toast(`Patch set ${updated.patchSets.length} created.`);
              location.hash = `#/change/${id}?ps=${updated.patchSets.length}`;
            } catch (err) {
              toast(errorText(err), 'error');
            }
          },
        }, 'Update from branch'),
        confirmButton('Mark as merged', () => setStatus('merged')),
        confirmButton('Abandon', () => setStatus('abandoned')),
      );
    } else if (change.status === 'abandoned') {
      actions.append(h('button', { type: 'button', onclick: () => setStatus('open').catch((e) => toast(errorText(e), 'error')) }, 'Reopen'));
    }
    actions.append(h('a', { class: 'button', href: api.patchUrl(id, psNumber), target: '_blank', rel: 'noopener' }, 'View patch'));

    const titleEl = h('h1', {}, h('span', { class: 'muted' }, `#${change.id} `), change.title);
    const editTitle = h('button', {
      type: 'button',
      class: 'link-button small',
      onclick: () => {
        const input = h('input', { type: 'text', maxlength: '200', 'aria-label': 'Title' });
        input.value = change.title;
        const desc = h('textarea', { rows: '4', maxlength: '20000', 'aria-label': 'Description' });
        desc.value = change.description;
        const form = h(
          'form',
          {
            class: 'edit-details',
            onsubmit: async (/** @type {SubmitEvent} */ e) => {
              e.preventDefault();
              try {
                await api.updateChange(id, { title: input.value, description: desc.value });
                await reload();
              } catch (err) {
                toast(errorText(err), 'error');
              }
            },
          },
          input,
          desc,
          h('div', { class: 'composer-actions' }, h('button', { type: 'submit', class: 'primary small' }, 'Save'), h('button', { type: 'button', class: 'small', onclick: () => renderHeader() }, 'Cancel')),
        );
        replace(header, form);
        input.focus();
      },
    }, 'Edit');

    replace(
      header,
      h('div', { class: 'title-row' }, titleEl, editTitle),
      h(
        'div',
        { class: 'meta-row' },
        badge(change.status === 'open' ? change.summary.state : change.status),
        h('span', {}, h('a', { href: `#/repo/${encodeURIComponent(change.repo)}` }, change.repo), ': ', h('code', {}, change.headRef), ' → ', h('code', {}, change.baseRef)),
        h('span', { class: 'muted' }, 'opened by ', change.author, ' ', timeAgo(change.createdAt)),
        actions,
      ),
      change.description ? h('div', { class: 'description' }, change.description) : null,
    );
  };

  const renderSummary = () => {
    const tabs = h(
      'div',
      { class: 'tabs ps-tabs', role: 'tablist', 'aria-label': 'Patch sets' },
      change.patchSets.map((/** @type {any} */ p) =>
        h(
          'a',
          { href: `#/change/${id}?ps=${p.number}`, class: p.number === psNumber ? 'tab active' : 'tab', role: 'tab', 'aria-selected': String(p.number === psNumber), title: `head ${p.headOid.slice(0, 7)}, base ${p.mergeBase ? p.mergeBase.slice(0, 7) : '(none)'}` },
          `Patch set ${p.number}`,
          h('code', { class: 'small' }, ` ${p.headOid.slice(0, 7)}`),
        ),
      ),
    );
    const verdicts = change.summary.verdicts.length === 0
      ? h('span', { class: 'muted' }, 'No verdicts on the latest patch set yet.')
      : change.summary.verdicts.map((/** @type {any} */ v) => h('span', { class: 'verdict' }, v.author, ' ', badge(v.verdict)));
    const viewToggle = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Diff layout' },
      ['unified', 'split'].map((v) =>
        h('button', { type: 'button', class: v === view ? 'active' : '', 'aria-pressed': String(v === view), onclick: () => setView(/** @type {'unified' | 'split'} */ (v)) }, v === 'unified' ? 'Unified' : 'Split'),
      ),
    );
    const adds = files.reduce((n, f) => n + f.additions, 0);
    const dels = files.reduce((n, f) => n + f.deletions, 0);
    replace(
      summaryBox,
      tabs,
      psNumber !== latest ? h('p', { class: 'notice' }, `You are looking at patch set ${psNumber}. `, h('a', { href: `#/change/${id}?ps=${latest}` }, `Go to the latest (${latest})`), '.') : null,
      h(
        'div',
        { class: 'summary-row' },
        h('span', {}, `${files.length} file${files.length === 1 ? '' : 's'} · `, h('span', { class: 'stat-add' }, `+${adds}`), ' ', h('span', { class: 'stat-del' }, `−${dels}`)),
        h('span', {}, change.summary.openThreads === 0 ? 'No open threads' : `${change.summary.openThreads} open thread${change.summary.openThreads === 1 ? '' : 's'}`),
        h('span', { class: 'verdicts' }, verdicts),
        h('span', { class: 'spacer' }),
        viewToggle,
      ),
    );
  };

  const renderFileList = () => {
    replace(
      fileList,
      h('h2', {}, 'Files'),
      h(
        'ul',
        {},
        files.map((f) => {
          const n = threadsFor(f.path).length;
          const slash = f.path.lastIndexOf('/');
          return h(
            'li',
            {},
            h(
              'a',
              { href: `#${fileAnchor(f.path)}`, title: f.path, onclick: (/** @type {MouseEvent} */ e) => { e.preventDefault(); document.getElementById(fileAnchor(f.path))?.scrollIntoView({ block: 'start' }); } },
              h('span', { class: `status status-${f.status}` }, { added: 'A', deleted: 'D', modified: 'M', mode: 'M' }[f.status]),
              h('span', { class: 'name' }, slash >= 0 ? h('span', { class: 'dir' }, f.path.slice(0, slash + 1)) : null, f.path.slice(slash + 1)),
              n > 0 ? h('span', { class: 'pill small' }, String(n)) : null,
            ),
          );
        }),
      ),
    );
  };

  const renderFiles = () => {
    /** @type {Map<string, number>} */
    const seen = new Map();
    cards = files.map((f) => {
      const index = seen.get(f.path) ?? 0;
      seen.set(f.path, index + 1);
      return new FileCard(f, { changeId: id, repo: change.repo, patchSet: psNumber, headOid: ps.headOid, canComment: change.status === 'open', view, threadsFor, reload }, index);
    });
    replace(filesBox, files.length === 0 ? h('p', { class: 'muted' }, 'This patch set changes no files.') : cards.map((c) => c.el));
  };

  /** @param {'unified' | 'split'} next */
  const setView = (next) => {
    view = next;
    savePref('view', next);
    for (const card of cards) {
      card.ctx.view = next;
      card.render();
    }
    renderSummary();
  };

  const renderOtherComments = () => {
    const others = change.threads.filter((/** @type {Thread} */ t) => t.root.patchSet !== psNumber);
    if (others.length === 0) {
      replace(otherBox);
      return;
    }
    replace(
      otherBox,
      h('h2', {}, 'Comments on other patch sets'),
      h('p', { class: 'muted small' }, 'Comments stay on the patch set they were written on. Carrying them forward to new patch sets is on the roadmap.'),
      h(
        'ul',
        { class: 'plain' },
        others.map((/** @type {Thread} */ t) =>
          h(
            'li',
            {},
            h('a', { href: `#/change/${id}?ps=${t.root.patchSet}` }, `Patch set ${t.root.patchSet}`),
            ` · ${t.root.path}:${t.root.line} (${t.root.side}) · `,
            h('strong', {}, t.root.author),
            ': ',
            t.root.body.length > 120 ? t.root.body.slice(0, 120) + '…' : t.root.body,
            t.root.resolved ? h('span', { class: 'muted' }, ' · resolved') : null,
            t.replies.length > 0 ? h('span', { class: 'muted' }, ` · ${t.replies.length} repl${t.replies.length === 1 ? 'y' : 'ies'}`) : null,
          ),
        ),
      ),
    );
  };

  const renderReviewBox = () => {
    const canReview = change.status === 'open' && psNumber === latest;
    /** @type {HTMLInputElement[]} */
    const radios = [];
    const choice = (/** @type {string} */ value, /** @type {string} */ label, /** @type {string} */ hint) => {
      const input = h('input', { type: 'radio', name: 'verdict', value, checked: value === 'comment' });
      radios.push(input);
      return h('label', { class: 'verdict-choice' }, input, h('span', {}, h('strong', {}, label), h('span', { class: 'muted small' }, ` ${hint}`)));
    };
    const history = change.reviews.length === 0
      ? h('p', { class: 'muted' }, 'No reviews yet.')
      : h(
          'ol',
          { class: 'reviews' },
          [...change.reviews].reverse().map((/** @type {any} */ r) =>
            h('li', {}, h('div', { class: 'comment-meta' }, h('strong', {}, r.author), ' ', badge(r.verdict), h('span', { class: 'muted' }, ` on patch set ${r.patchSet} · `), timeAgo(r.createdAt)), r.body ? h('div', { class: 'comment-body' }, r.body) : null),
          ),
        );
    const form = canReview
      ? (() => {
          const box = composer({
            label: 'Review summary',
            submitLabel: 'Submit review',
            onCancel: () => {
              const ta = box.querySelector('textarea');
              if (ta) ta.value = '';
            },
            onSubmit: async (body) => {
              const verdict = radios.find((r) => r.checked)?.value ?? 'comment';
              await api.addReview(id, { patchSet: psNumber, verdict, body });
              toast('Review submitted.');
              await reload();
            },
          });
          return h('div', {}, h('fieldset', { class: 'verdicts-choice' }, h('legend', {}, 'Your verdict on patch set ' + psNumber), choice('comment', 'Comment', 'Feedback without a verdict'), choice('approve', 'Approve', 'Ready to merge'), choice('request_changes', 'Request changes', 'Must be addressed first')), box);
        })()
      : h('p', { class: 'muted' }, change.status !== 'open' ? `This change is ${change.status}.` : `Reviews apply to the latest patch set (${latest}).`);
    replace(reviewBox, h('h2', {}, 'Review'), form, h('h3', {}, 'History'), history);
  };

  renderHeader();
  renderSummary();
  renderFileList();
  renderFiles();
  renderOtherComments();
  renderReviewBox();
  replace(app, header, summaryBox, h('div', { class: 'change-layout' }, fileList, h('div', { class: 'change-main' }, filesBox, otherBox, reviewBox)));

  // Keyboard navigation between files and hunks.
  /** @param {string} selector @param {number} dir */
  const jump = (selector, dir) => {
    const items = /** @type {HTMLElement[]} */ ([...app.querySelectorAll(selector)]);
    if (items.length === 0) return;
    const y = 80;
    const current = items.findIndex((el) => el.getBoundingClientRect().top > y + 1);
    let target;
    if (dir > 0) target = items[current === -1 ? items.length - 1 : current];
    else {
      const before = items.filter((el) => el.getBoundingClientRect().top < y - 1);
      target = before[before.length - 1] ?? items[0];
    }
    target?.scrollIntoView({ block: 'start' });
    target?.classList.add('flash');
    setTimeout(() => target?.classList.remove('flash'), 600);
  };
  document.addEventListener(
    'keydown',
    (e) => {
      const target = /** @type {HTMLElement} */ (e.target);
      if (target.closest('input, textarea, select, [contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) {
        if (e.key === 'Escape') for (const c of cards) c.closeComposer();
        return;
      }
      if (e.key === 'j') jump('section.file', 1);
      else if (e.key === 'k') jump('section.file', -1);
      else if (e.key === 'n') jump('tr.hunk-header', 1);
      else if (e.key === 'p') jump('tr.hunk-header', -1);
      else if (e.key === 'u') setView(view === 'unified' ? 'split' : 'unified');
      else if (e.key === 'r') {
        e.preventDefault();
        reviewBox.scrollIntoView({ block: 'start' });
        reviewBox.querySelector('textarea')?.focus();
      } else if (e.key === 'Escape') for (const c of cards) c.closeComposer();
    },
    { signal },
  );
  window.addEventListener('hashchange', () => pageListeners.abort(), { signal, once: true });
}
