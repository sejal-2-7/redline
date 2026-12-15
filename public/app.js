// The Redline single-page app: a hash router and the list pages.
import { api } from './api.js';
import { h, replace, timeAgo, toast } from './dom.js';
import { renderChange } from './views/change.js';
import { badge, session } from './shared.js';

const app = /** @type {HTMLElement} */ (document.getElementById('app'));

/**
 * @param {string} title
 * @param {...import('./dom.js').Child} rest
 */
function pageHeader(title, ...rest) {
  return h('div', { class: 'page-header' }, h('h1', {}, title), ...rest);
}

/** @param {string} which */
function setNav(which) {
  for (const a of document.querySelectorAll('[data-nav]')) {
    a.classList.toggle('active', a.getAttribute('data-nav') === which);
  }
}

/**
 * The change list, filtered by status.
 * @param {URLSearchParams} params
 */
async function renderDashboard(params) {
  setNav('changes');
  const status = params.get('status') ?? 'open';
  const [changes, repos] = await Promise.all([api.changes({ status: status === 'all' ? undefined : status }), api.repos()]);
  const tabs = h(
    'div',
    { class: 'tabs', role: 'tablist' },
    ['open', 'merged', 'abandoned', 'all'].map((s) =>
      h('a', { href: `#/?status=${s}`, class: s === status ? 'tab active' : 'tab', role: 'tab', 'aria-selected': String(s === status) }, s[0]?.toUpperCase() + s.slice(1)),
    ),
  );
  const table =
    changes.length === 0
      ? h(
          'div',
          { class: 'empty-state' },
          h('p', {}, status === 'open' ? 'No open changes.' : 'Nothing here yet.'),
          repos.length > 0 ? h('p', {}, 'Start a review from a ', h('a', { href: `#/repo/${encodeURIComponent(repos[0].name)}` }, 'repository page'), '.') : h('p', {}, 'Run ', h('code', {}, 'npm run seed'), ' to create sample repositories.'),
        )
      : h(
          'table',
          { class: 'list' },
          h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Change'), h('th', {}, 'Repository'), h('th', {}, 'Review'), h('th', { class: 'num' }, 'Threads'), h('th', {}, 'Updated'))),
          h(
            'tbody',
            {},
            changes.map((/** @type {any} */ c) =>
              h(
                'tr',
                {},
                h('td', { class: 'muted' }, String(c.id)),
                h(
                  'td',
                  {},
                  h('a', { href: `#/change/${c.id}`, class: 'change-title' }, c.title),
                  h('div', { class: 'sub' }, h('code', {}, c.headRef), ' → ', h('code', {}, c.baseRef), ` · ${c.patchSets} patch set${c.patchSets === 1 ? '' : 's'} · by ${c.author}`),
                ),
                h('td', {}, h('a', { href: `#/repo/${encodeURIComponent(c.repo)}` }, c.repo)),
                h('td', {}, c.status === 'open' ? badge(c.reviewState) : badge(c.status)),
                h('td', { class: 'num' }, c.openThreads > 0 ? h('span', { class: 'pill' }, `${c.openThreads} open`) : h('span', { class: 'muted' }, '—')),
                h('td', { class: 'muted' }, timeAgo(c.updatedAt)),
              ),
            ),
          ),
        );
  replace(app, pageHeader('Changes'), tabs, table);
}

async function renderRepos() {
  setNav('repos');
  const repos = await api.repos();
  replace(
    app,
    pageHeader('Repositories'),
    repos.length === 0
      ? h('div', { class: 'empty-state' }, h('p', {}, 'No repositories found. Run ', h('code', {}, 'npm run seed'), ' or start the server with ', h('code', {}, '--repos <dir>'), '.'))
      : h(
          'ul',
          { class: 'cards' },
          repos.map((/** @type {any} */ r) =>
            h(
              'li',
              { class: 'card' },
              h('a', { href: `#/repo/${encodeURIComponent(r.name)}`, class: 'card-title' }, r.name),
              h('div', { class: 'sub' }, `${r.branches.length} branch${r.branches.length === 1 ? '' : 'es'} · default `, h('code', {}, r.defaultBranch ?? '—'), r.bare ? ' · bare' : ''),
            ),
          ),
        ),
  );
}

/**
 * A repository: recent history and the form that starts a review.
 * @param {string} name
 */
async function renderRepo(name) {
  setNav('repos');
  const repo = await api.repo(name);
  const defaultBranch = repo.defaultBranch ?? repo.branches[0];
  const others = repo.branches.filter((/** @type {string} */ b) => b !== defaultBranch);
  /** @param {string} id @param {string} selected */
  const branchSelect = (id, selected) =>
    h('select', { id, name: id }, repo.branches.map((/** @type {string} */ b) => h('option', { value: b, selected: b === selected }, b)));
  const baseSel = branchSelect('base', defaultBranch);
  const headSel = branchSelect('head', others[0] ?? defaultBranch);
  const title = h('input', { id: 'title', name: 'title', type: 'text', maxlength: '200', required: true, placeholder: 'What does this change do?' });
  const description = h('textarea', { id: 'description', name: 'description', rows: '4', maxlength: '20000', placeholder: 'Why is it needed? What should reviewers look at first?' });
  const preview = h('div', { class: 'preview' });
  const submit = h('button', { type: 'submit', class: 'primary' }, 'Start review');
  let titleTouched = false;
  title.addEventListener('input', () => (titleTouched = true));

  const refreshPreview = async () => {
    replace(preview, h('p', { class: 'muted' }, 'Comparing…'));
    try {
      const cmp = await api.compare(name, baseSel.value, headSel.value);
      if (!titleTouched && cmp.commits.length > 0) title.value = cmp.commits[cmp.commits.length - 1].subject;
      submit.disabled = cmp.commits.length === 0;
      const adds = cmp.files.reduce((/** @type {number} */ n, /** @type {any} */ f) => n + f.additions, 0);
      const dels = cmp.files.reduce((/** @type {number} */ n, /** @type {any} */ f) => n + f.deletions, 0);
      replace(
        preview,
        cmp.commits.length === 0
          ? h('p', { class: 'muted' }, `${headSel.value} has no commits that are not already in ${baseSel.value}.`)
          : [
              h('p', { class: 'sub' }, `${cmp.commits.length} commit${cmp.commits.length === 1 ? '' : 's'}, ${cmp.files.length} file${cmp.files.length === 1 ? '' : 's'} changed, `, h('span', { class: 'stat-add' }, `+${adds}`), ' ', h('span', { class: 'stat-del' }, `−${dels}`), cmp.mergeBaseCount > 1 ? ' · several merge bases, using the first' : ''),
              h('ol', { class: 'commits' }, cmp.commits.map((/** @type {any} */ c) => h('li', {}, h('code', {}, c.shortOid), ' ', c.subject, h('span', { class: 'muted' }, ' · ', c.author, ' · '), timeAgo(c.time)))),
            ],
      );
    } catch (err) {
      submit.disabled = true;
      replace(preview, h('p', { class: 'error' }, err instanceof Error ? err.message : String(err)));
    }
  };
  baseSel.addEventListener('change', refreshPreview);
  headSel.addEventListener('change', refreshPreview);

  const form = h(
    'form',
    {
      class: 'new-change',
      onsubmit: async (/** @type {SubmitEvent} */ e) => {
        e.preventDefault();
        submit.disabled = true;
        try {
          const change = await api.createChange({ repo: name, base: baseSel.value, head: headSel.value, title: title.value, description: description.value });
          location.hash = `#/change/${change.id}`;
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), 'error');
          submit.disabled = false;
        }
      },
    },
    h('h2', {}, 'Start a review'),
    h('div', { class: 'row' }, h('label', { for: 'head' }, 'Review ', headSel), h('span', { class: 'arrow' }, '→'), h('label', { for: 'base' }, 'into ', baseSel)),
    h('label', { for: 'title', class: 'block' }, 'Title', title),
    h('label', { for: 'description', class: 'block' }, 'Description', description),
    preview,
    h('div', { class: 'actions' }, submit),
  );

  const [log, changes] = await Promise.all([api.log(name, defaultBranch, 15), api.changes({ repo: name })]);
  replace(
    app,
    pageHeader(name, h('span', { class: 'sub' }, `${repo.branches.length} branches`)),
    h(
      'div',
      { class: 'two-col' },
      form,
      h(
        'section',
        {},
        h('h2', {}, 'Changes in this repository'),
        changes.length === 0
          ? h('p', { class: 'muted' }, 'None yet.')
          : h('ul', { class: 'plain' }, changes.map((/** @type {any} */ c) => h('li', {}, h('a', { href: `#/change/${c.id}` }, `#${c.id} ${c.title}`), ' ', badge(c.status === 'open' ? c.reviewState : c.status)))),
        h('h2', {}, `Recent commits on ${defaultBranch}`),
        h('ol', { class: 'commits' }, log.map((/** @type {any} */ c) => h('li', {}, h('code', {}, c.shortOid), ' ', c.subject, h('span', { class: 'muted' }, ' · ', c.author, ' · '), timeAgo(c.time)))),
      ),
    ),
  );
  await refreshPreview();
}

async function route() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const [path = '/', queryString = ''] = hash.split('?');
  const params = new URLSearchParams(queryString);
  const parts = path.split('/').filter(Boolean);
  try {
    if (parts.length === 0) await renderDashboard(params);
    else if (parts[0] === 'repos') await renderRepos();
    else if (parts[0] === 'repo' && parts[1]) await renderRepo(decodeURIComponent(parts[1]));
    else if (parts[0] === 'change' && parts[1] && /^\d+$/.test(parts[1])) {
      setNav('changes');
      await renderChange(app, Number(parts[1]), params);
    } else replace(app, pageHeader('Not found'), h('p', {}, h('a', { href: '#/' }, 'Back to changes')));
  } catch (err) {
    replace(app, pageHeader('Something went wrong'), h('p', { class: 'error' }, err instanceof Error ? err.message : String(err)), h('p', {}, h('a', { href: '#/' }, 'Back to changes')));
  }
}

async function start() {
  const info = await api.info();
  session.user = info.user;
  const who = document.getElementById('whoami');
  if (who) who.textContent = `Signed in locally as ${info.user}`;
  const help = /** @type {HTMLDialogElement} */ (document.getElementById('help-dialog'));
  document.getElementById('help-button')?.addEventListener('click', () => help.showModal());
  document.addEventListener('keydown', (e) => {
    const target = /** @type {HTMLElement} */ (e.target);
    if (target.closest('input, textarea, select, [contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '?') {
      e.preventDefault();
      if (!help.open) help.showModal();
    }
  });
  window.addEventListener('hashchange', route);
  // If a change page was opened by its path (for example /change/3), move to the hash route.
  const m = /^\/change\/(\d+)$/.exec(location.pathname);
  if (m && !location.hash) {
    history.replaceState(null, '', `/#/change/${m[1]}`);
  }
  await route();
}

start().catch((err) => {
  replace(app, h('p', { class: 'error pad' }, `Redline could not start: ${err instanceof Error ? err.message : String(err)}`));
});
