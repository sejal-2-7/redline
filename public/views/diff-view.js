// Renders one file's diff (unified or side by side), with expandable
// context, line-number buttons that open a comment box, and inline threads.
import { api } from '../api.js';
import { append, h, replace, timeAgo, toast } from '../dom.js';
import { errorText, session } from '../shared.js';

/**
 * @typedef {object} DiffLine
 * @property {' ' | '-' | '+'} kind
 * @property {number | null} oldNo
 * @property {number | null} newNo
 * @property {string} text
 * @property {boolean} noNewline
 */

/**
 * @typedef {object} Hunk
 * @property {number} oldStart
 * @property {number} oldCount
 * @property {number} newStart
 * @property {number} newCount
 * @property {string} header
 * @property {DiffLine[]} lines
 */

/**
 * @typedef {object} FileDiff
 * @property {string} path
 * @property {'added' | 'deleted' | 'modified' | 'mode'} status
 * @property {string | null} oldMode
 * @property {string | null} newMode
 * @property {boolean} binary
 * @property {number} additions
 * @property {number} deletions
 * @property {Hunk[]} hunks
 * @property {boolean} tooLarge
 * @property {number} newLines  number of lines in the new file
 */

/**
 * @typedef {object} Comment
 * @property {string} id
 * @property {number} patchSet
 * @property {string} path
 * @property {'old' | 'new'} side
 * @property {number} line
 * @property {string} body
 * @property {string} author
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {string | null} parentId
 * @property {boolean} resolved
 */

/** @typedef {{ root: Comment, replies: Comment[] }} Thread */

/**
 * What a file card needs from the change page.
 * @typedef {object} FileContext
 * @property {number} changeId
 * @property {string} repo
 * @property {number} patchSet
 * @property {string} headOid
 * @property {boolean} canComment
 * @property {'unified' | 'split'} view
 * @property {(path: string) => Thread[]} threadsFor
 * @property {() => Promise<void>} reload   refetches the change and re-renders threads
 */

/**
 * A hidden stretch of unchanged lines between (or around) hunks.
 * @typedef {object} Gap
 * @property {number} newFrom   first hidden line in the new file
 * @property {number} newTo   last hidden line
 * @property {number} delta     newNo - oldNo for lines in this gap
 * @property {string[] | null} lines  loaded text, once expanded
 */

/** @param {Hunk} hunk */
function hunkBounds(hunk) {
  const oldBegin = hunk.oldCount ? hunk.oldStart : hunk.oldStart + 1;
  const newBegin = hunk.newCount ? hunk.newStart : hunk.newStart + 1;
  return { oldBegin, newBegin, oldEnd: oldBegin + hunk.oldCount, newEnd: newBegin + hunk.newCount };
}

/**
 * The hidden context before each hunk, and after the last one.
 * @param {FileDiff} file
 * @returns {Gap[]}  gaps[i] sits before hunks[i]; the last entry follows the last hunk
 */
function computeGaps(file) {
  /** @type {Gap[]} */
  const gaps = [];
  if (file.status !== 'modified' || file.hunks.length === 0) return gaps;
  let prevNew = 1;
  for (const hunk of file.hunks) {
    const b = hunkBounds(hunk);
    gaps.push({ newFrom: prevNew, newTo: b.newBegin - 1, delta: b.newBegin - b.oldBegin, lines: null });
    prevNew = b.newEnd;
  }
  const last = /** @type {Hunk} */ (file.hunks[file.hunks.length - 1]);
  const lb = hunkBounds(last);
  gaps.push({ newFrom: prevNew, newTo: file.newLines, delta: lb.newEnd - lb.oldEnd, lines: null });
  return gaps;
}

/** @param {string} path */
export function fileAnchor(path) {
  return 'file-' + Array.from(new TextEncoder().encode(path), (b) => b.toString(16).padStart(2, '0')).join('');
}

export class FileCard {
  /**
   * @param {FileDiff} file
   * @param {FileContext} ctx
   * @param {number} index  position among files with the same path (type changes)
   */
  constructor(file, ctx, index) {
    this.file = file;
    this.ctx = ctx;
    this.index = index;
    this.gaps = computeGaps(file);
    this.collapsed = false;
    this.el = h('section', { class: 'file', id: index === 0 ? fileAnchor(file.path) : undefined, 'data-path': file.path });
    /** @type {HTMLElement | null} */
    this.openComposer = null;
    this.render();
  }

  render() {
    const f = this.file;
    const threads = this.ctx.threadsFor(f.path);
    const header = h(
      'header',
      { class: 'file-header' },
      h('button', { type: 'button', class: 'collapse', 'aria-expanded': String(!this.collapsed), title: 'Collapse or expand this file', onclick: () => { this.collapsed = !this.collapsed; this.render(); } }, this.collapsed ? '▸' : '▾'),
      h('span', { class: `status status-${f.status}` }, { added: 'A', deleted: 'D', modified: 'M', mode: 'M' }[f.status]),
      h('span', { class: 'path' }, f.path),
      f.oldMode && f.newMode && f.oldMode !== f.newMode ? h('span', { class: 'mode' }, `${f.oldMode} → ${f.newMode}`) : null,
      h('span', { class: 'spacer' }),
      threads.length > 0 ? h('span', { class: 'pill', title: 'Comment threads on this file' }, `💬 ${threads.length}`) : null,
      h('span', { class: 'stat-add' }, `+${f.additions}`),
      h('span', { class: 'stat-del' }, `−${f.deletions}`),
    );
    if (this.collapsed) {
      replace(this.el, header);
      return;
    }
    replace(this.el, header, this.body(threads));
  }

  /** @param {Thread[]} threads */
  body(threads) {
    const f = this.file;
    if (f.binary) return h('p', { class: 'file-note' }, 'Binary file not shown.');
    if (f.tooLarge) {
      return h(
        'div',
        { class: 'file-note' },
        `This diff is large (${f.additions + f.deletions} changed lines) and is not loaded automatically. `,
        h('button', { type: 'button', onclick: () => this.loadFull() }, 'Load diff'),
      );
    }
    if (f.hunks.length === 0) {
      return h('p', { class: 'file-note' }, f.status === 'mode' ? 'Only the file mode changed.' : f.status === 'added' ? 'Empty file added.' : 'Empty file.');
    }
    /** @type {Map<string, Thread[]>} */
    const byAnchor = new Map();
    for (const t of threads) {
      const key = `${t.root.side}:${t.root.line}`;
      byAnchor.set(key, [...(byAnchor.get(key) ?? []), t]);
    }
    const placed = new Set();
    const table = h('table', { class: `diff diff-${this.ctx.view}` });
    const tbody = h('tbody');
    table.append(this.colgroup(), tbody);

    f.hunks.forEach((hunk, i) => {
      const gap = this.gaps[i];
      if (gap) this.gapRows(tbody, gap, byAnchor, placed);
      tbody.append(
        h('tr', { class: 'hunk-header', 'data-hunk': String(i) }, h('td', { colspan: this.ctx.view === 'split' ? '4' : '3' }, `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`, hunk.header ? h('span', { class: 'func' }, ` ${hunk.header}`) : null)),
      );
      if (this.ctx.view === 'split') this.splitRows(tbody, hunk.lines, byAnchor, placed);
      else for (const line of hunk.lines) this.unifiedRow(tbody, line, byAnchor, placed);
    });
    const tail = this.gaps[f.hunks.length];
    if (tail) this.gapRows(tbody, tail, byAnchor, placed);

    const unplaced = threads.filter((t) => !placed.has(t.root.id));
    return h(
      'div',
      { class: 'file-body' },
      table,
      unplaced.length > 0
        ? h('div', { class: 'unplaced' }, h('h4', {}, 'Comments on lines not shown above'), unplaced.map((t) => this.threadView(t, true)))
        : null,
    );
  }

  colgroup() {
    return this.ctx.view === 'split'
      ? h('colgroup', {}, h('col', { class: 'num-col' }), h('col', { class: 'code-col' }), h('col', { class: 'num-col' }), h('col', { class: 'code-col' }))
      : h('colgroup', {}, h('col', { class: 'num-col' }), h('col', { class: 'num-col' }), h('col', { class: 'code-col' }));
  }

  /**
   * A line-number cell that opens a comment box when clicked.
   * @param {number | null} no       the number to show
   * @param {'old' | 'new'} side     where a comment made here is anchored
   * @param {number | null} anchor   the line on that side
   * @param {HTMLTableRowElement} row
   */
  numCell(no, side, anchor, row) {
    if (no === null || anchor === null) return h('td', { class: 'num num-empty' });
    if (!this.ctx.canComment) return h('td', { class: 'num' }, String(no));
    const label = `Comment on ${side} line ${anchor}`;
    return h(
      'td',
      { class: 'num' },
      h('button', { type: 'button', class: 'line-no', title: label, 'aria-label': label, onclick: () => this.openNewComment(row, side, anchor) }, String(no)),
    );
  }

  /** @param {DiffLine} line */
  codeCell(line) {
    return h('td', { class: 'code' }, h('span', { class: 'marker', 'aria-hidden': 'true' }, line.kind === ' ' ? ' ' : line.kind === '-' ? '−' : '+'), line.text, line.noNewline ? h('span', { class: 'no-newline', title: 'No newline at end of file' }, '⏎̸') : null);
  }

  /**
   * @param {HTMLTableSectionElement} tbody
   * @param {DiffLine} line
   * @param {Map<string, Thread[]>} byAnchor
   * @param {Set<string>} placed
   */
  unifiedRow(tbody, line, byAnchor, placed) {
    const row = h('tr', { class: `line line-${{ ' ': 'ctx', '-': 'del', '+': 'add' }[line.kind]}` });
    const oldSide = line.kind === '-' || line.kind === ' ';
    const newSide = line.kind === '+' || line.kind === ' ';
    // On context lines both numbers open a comment on the new side.
    row.append(
      oldSide ? this.numCell(line.oldNo, line.kind === ' ' ? 'new' : 'old', line.kind === ' ' ? line.newNo : line.oldNo, row) : h('td', { class: 'num num-empty' }),
      newSide ? this.numCell(line.newNo, 'new', line.newNo, row) : h('td', { class: 'num num-empty' }),
      this.codeCell(line),
    );
    tbody.append(row);
    /** @type {Thread[]} */
    const here = [];
    if (oldSide && line.oldNo !== null) here.push(...(byAnchor.get(`old:${line.oldNo}`) ?? []));
    if (newSide && line.newNo !== null) here.push(...(byAnchor.get(`new:${line.newNo}`) ?? []));
    this.threadRows(tbody, here, placed);
  }

  /**
   * Pairs deletions with additions so they sit side by side.
   * @param {HTMLTableSectionElement} tbody
   * @param {DiffLine[]} lines
   * @param {Map<string, Thread[]>} byAnchor
   * @param {Set<string>} placed
   */
  splitRows(tbody, lines, byAnchor, placed) {
    let i = 0;
    while (i < lines.length) {
      const line = /** @type {DiffLine} */ (lines[i]);
      if (line.kind === ' ') {
        this.splitRow(tbody, line, line, byAnchor, placed);
        i++;
        continue;
      }
      /** @type {DiffLine[]} */
      const dels = [];
      /** @type {DiffLine[]} */
      const adds = [];
      while (i < lines.length && lines[i]?.kind === '-') dels.push(/** @type {DiffLine} */ (lines[i++]));
      while (i < lines.length && lines[i]?.kind === '+') adds.push(/** @type {DiffLine} */ (lines[i++]));
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) this.splitRow(tbody, dels[k] ?? null, adds[k] ?? null, byAnchor, placed);
    }
  }

  /**
   * @param {HTMLTableSectionElement} tbody
   * @param {DiffLine | null} left
   * @param {DiffLine | null} right
   * @param {Map<string, Thread[]>} byAnchor
   * @param {Set<string>} placed
   */
  splitRow(tbody, left, right, byAnchor, placed) {
    const row = h('tr', { class: 'line' });
    const cls = (/** @type {DiffLine | null} */ l) => (l === null ? 'code code-empty' : l.kind === '-' ? 'code code-del' : l.kind === '+' ? 'code code-add' : 'code');
    const leftCell = left ? this.codeCell(left) : h('td');
    leftCell.className = cls(left);
    const rightCell = right ? this.codeCell(right) : h('td');
    rightCell.className = cls(right);
    row.append(this.numCell(left ? left.oldNo : null, 'old', left ? left.oldNo : null, row), leftCell, this.numCell(right ? right.newNo : null, 'new', right ? right.newNo : null, row), rightCell);
    tbody.append(row);
    /** @type {Thread[]} */
    const here = [];
    if (left && left.oldNo !== null) here.push(...(byAnchor.get(`old:${left.oldNo}`) ?? []));
    if (right && right.newNo !== null) here.push(...(byAnchor.get(`new:${right.newNo}`) ?? []));
    this.threadRows(tbody, here, placed);
  }

  /**
   * @param {HTMLTableSectionElement} tbody
   * @param {Thread[]} threads
   * @param {Set<string>} placed
   */
  threadRows(tbody, threads, placed) {
    for (const t of threads) {
      if (placed.has(t.root.id)) continue;
      placed.add(t.root.id);
      tbody.append(h('tr', { class: 'thread-row' }, h('td', { colspan: this.ctx.view === 'split' ? '4' : '3' }, this.threadView(t, false))));
    }
  }

  /**
   * Rows for a hidden stretch of context: a button, or the loaded lines.
   * @param {HTMLTableSectionElement} tbody
   * @param {Gap} gap
   * @param {Map<string, Thread[]>} byAnchor
   * @param {Set<string>} placed
   */
  gapRows(tbody, gap, byAnchor, placed) {
    const cols = this.ctx.view === 'split' ? '4' : '3';
    if (gap.lines) {
      gap.lines.forEach((text, k) => {
        const newNo = gap.newFrom + k;
        const line = /** @type {DiffLine} */ ({ kind: ' ', oldNo: newNo - gap.delta, newNo, text, noNewline: false });
        if (this.ctx.view === 'split') this.splitRow(tbody, line, line, byAnchor, placed);
        else this.unifiedRow(tbody, line, byAnchor, placed);
      });
      return;
    }
    if (gap.newTo < gap.newFrom) return;
    const count = gap.newTo - gap.newFrom + 1;
    const label = `Show ${count} hidden line${count === 1 ? '' : 's'}`;
    tbody.append(
      h('tr', { class: 'gap' }, h('td', { colspan: cols }, h('button', { type: 'button', class: 'expand', onclick: () => this.expand(gap) }, `⋯ ${label} ⋯`))),
    );
  }

  /** @param {Gap} gap */
  async expand(gap) {
    try {
      const res = await api.lines(this.ctx.repo, this.ctx.headOid, this.file.path, gap.newFrom, Math.min(gap.newTo, gap.newFrom + 4999));
      gap.lines = res.lines;
      gap.newTo = gap.newFrom + res.lines.length - 1;
      this.render();
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  async loadFull() {
    try {
      const full = await api.file(this.ctx.changeId, this.ctx.patchSet, this.file.path, this.index);
      this.file = full;
      this.gaps = computeGaps(full);
      this.render();
    } catch (err) {
      toast(errorText(err), 'error');
    }
  }

  closeComposer() {
    this.openComposer?.remove();
    this.openComposer = null;
  }

  /**
   * Opens a comment box under a diff row.
   * @param {HTMLTableRowElement} row
   * @param {'old' | 'new'} side
   * @param {number} line
   */
  openNewComment(row, side, line) {
    this.closeComposer();
    const cols = this.ctx.view === 'split' ? '4' : '3';
    const box = composer({
      label: `Comment on ${side === 'old' ? 'old' : 'new'} line ${line}`,
      submitLabel: 'Comment',
      onCancel: () => this.closeComposer(),
      onSubmit: async (body) => {
        await api.addComment(this.ctx.changeId, { patchSet: this.ctx.patchSet, path: this.file.path, side, line, body });
        this.openComposer = null;
        await this.ctx.reload();
      },
    });
    const tr = h('tr', { class: 'composer-row' }, h('td', { colspan: cols }, box));
    row.after(tr);
    this.openComposer = tr;
    box.querySelector('textarea')?.focus();
  }

  /**
   * @param {Thread} t
   * @param {boolean} showAnchor
   */
  threadView(t, showAnchor) {
    const el = h('div', { class: `thread${t.root.resolved ? ' resolved' : ''}`, 'data-thread': t.root.id });
    const replyArea = h('div', { class: 'reply-area' });
    const actions = h(
      'div',
      { class: 'thread-actions' },
      this.ctx.canComment
        ? h('button', {
            type: 'button',
            onclick: () => {
              replace(
                replyArea,
                composer({
                  label: 'Reply',
                  submitLabel: 'Reply',
                  onCancel: () => replace(replyArea),
                  onSubmit: async (body) => {
                    await api.addComment(this.ctx.changeId, { parentId: t.root.id, body });
                    await this.ctx.reload();
                  },
                }),
              );
              replyArea.querySelector('textarea')?.focus();
            },
          }, 'Reply')
        : null,
      h('button', {
        type: 'button',
        onclick: async () => {
          try {
            await api.updateComment(this.ctx.changeId, t.root.id, { resolved: !t.root.resolved });
            await this.ctx.reload();
          } catch (err) {
            toast(errorText(err), 'error');
          }
        },
      }, t.root.resolved ? 'Reopen' : 'Resolve'),
    );
    append(el, [
      showAnchor ? h('div', { class: 'anchor muted' }, `${t.root.side === 'old' ? 'Old' : 'New'} line ${t.root.line}`) : null,
      t.root.resolved ? h('div', { class: 'resolved-note' }, '✓ Resolved') : null,
      [t.root, ...t.replies].map((c) => this.commentView(c)),
      replyArea,
      actions,
    ]);
    return el;
  }

  /** @param {Comment} c */
  commentView(c) {
    const bodyEl = h('div', { class: 'comment-body' }, c.body);
    const wrap = h(
      'div',
      { class: 'comment', id: `comment-${c.id}` },
      h('div', { class: 'comment-meta' }, h('strong', {}, c.author), ' · ', timeAgo(c.createdAt), c.updatedAt !== c.createdAt ? h('span', { class: 'muted' }, ' · edited') : null),
      bodyEl,
    );
    if (c.author === session.user) {
      const edit = h('button', {
        type: 'button',
        class: 'link-button small',
        onclick: () => {
          const box = composer({
            label: 'Edit comment',
            submitLabel: 'Save',
            initial: c.body,
            onCancel: () => box.replaceWith(bodyEl),
            onSubmit: async (body) => {
              await api.updateComment(this.ctx.changeId, c.id, { body });
              await this.ctx.reload();
            },
          });
          bodyEl.replaceWith(box);
          box.querySelector('textarea')?.focus();
        },
      }, 'Edit');
      wrap.querySelector('.comment-meta')?.append(' · ', edit);
    }
    return wrap;
  }
}

/**
 * A text box with submit and cancel buttons. Ctrl/Cmd+Enter submits.
 * @param {{ label: string, submitLabel: string, initial?: string, onSubmit: (body: string) => Promise<void>, onCancel: () => void }} opts
 */
export function composer(opts) {
  const textarea = h('textarea', { rows: '3', maxlength: '10000', 'aria-label': opts.label, placeholder: `${opts.label}…` });
  textarea.value = opts.initial ?? '';
  const submit = h('button', { type: 'submit', class: 'primary small' }, opts.submitLabel);
  const form = h(
    'form',
    {
      class: 'composer',
      onsubmit: async (/** @type {SubmitEvent} */ e) => {
        e.preventDefault();
        if (textarea.value.trim() === '') {
          textarea.focus();
          return;
        }
        submit.disabled = true;
        try {
          await opts.onSubmit(textarea.value);
        } catch (err) {
          toast(errorText(err), 'error');
          submit.disabled = false;
        }
      },
    },
    textarea,
    h('div', { class: 'composer-actions' }, h('span', { class: 'muted small' }, 'Ctrl+Enter to send'), submit, h('button', { type: 'button', class: 'small', onclick: () => opts.onCancel() }, 'Cancel')),
  );
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      opts.onCancel();
    }
  });
  return form;
}
