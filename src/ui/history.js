import { el, icon, mmss } from '../dom.js';
import { getExercise } from '../exercises.js';
import {
  loadHistory,
  historyStats,
  heatmapData,
  clearHistory,
  deleteSession,
  dayKey,
  exportBackup,
  parseBackup,
  mergeHistory,
  sanitizeSettings
} from '../storage.js';
import * as audio from '../audio.js';
import * as haptics from '../haptics.js';

const RECENT_SHOWN = 20;

function intensity(seconds) {
  if (seconds <= 0) return 0.05;
  if (seconds < 120) return 0.22;
  if (seconds < 300) return 0.42;
  if (seconds < 600) return 0.66;
  return 0.9;
}

/** Whole calendar days since the epoch, in local time — immune to DST. */
function dayIndex(ts) {
  const d = new Date(ts);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
}

/**
 * "Today", "Yesterday", "3 days ago", or a date. Counted in calendar days, not
 * 24-hour blocks measured from midnight: that used to file a session from
 * yesterday evening under "Today" and one from two days back under "Yesterday".
 */
function relative(ts) {
  const days = dayIndex(Date.now()) - dayIndex(ts);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function history(app) {
  let list = loadHistory();

  const body = el('div', { class: 'screen__scroll' });

  // There is no account to sync through, so a backup file is how history moves
  // between devices: export on one, import on the other.
  const fileInput = el('input', {
    type: 'file',
    accept: 'application/json,.json',
    hidden: true,
    onchange: (e) => {
      const file = e.target.files && e.target.files[0];
      // Reset first, so picking the same file twice still fires a change event.
      e.target.value = '';
      if (file) importBackup(file);
    }
  });

  async function importBackup(file) {
    let backup;
    try {
      backup = parseBackup(await file.text());
    } catch (err) {
      app.toast(err.message);
      return;
    }

    if (backup.history.length === 0 && !backup.settings) {
      app.toast('That backup is empty.');
      return;
    }

    const { added, dropped } = mergeHistory(backup.history);
    list = loadHistory();
    render();

    if (backup.settings && confirm('Also restore the settings saved in this backup?')) {
      applySettings(backup.settings);
    }

    const parts = [
      added === 0
        ? 'Already up to date'
        : `Added ${added} ${added === 1 ? 'session' : 'sessions'}`
    ];
    if (dropped > 0) parts.push(`${dropped} oldest trimmed`);
    app.toast(parts.join(' · '));
  }

  /** Same wiring the app does at boot, so a restore takes effect immediately. */
  function applySettings(incoming) {
    Object.assign(app.settings, sanitizeSettings(incoming));
    app.save();
    app.setBrightness(app.settings.brightness);
    app.applyTheme();
    audio.setMode(app.settings.sound);
    haptics.setEnabled(app.settings.haptics);
  }

  const root = el('div', { class: 'screen' }, [
    el('div', { class: 'topbar' }, [
      el(
        'button',
        { class: 'icon-btn', type: 'button', 'aria-label': 'Back', onclick: () => app.go('home') },
        [icon('back')]
      ),
      el('h1', { class: 'title' }, 'history'),
      el('div', { style: { width: '44px' } })
    ]),
    body,
    fileInput
  ]);

  function stat(value, label) {
    return el('div', { class: 'stat' }, [
      el('div', { class: 'stat__value' }, String(value)),
      el('div', { class: 'stat__label' }, label)
    ]);
  }

  function action(label, onclick) {
    return el('button', { class: 'btn btn--quiet', type: 'button', onclick }, label);
  }

  function render() {
    // A device you have just installed on is exactly where importing matters
    // most, so the empty state keeps that button.
    if (list.length === 0) {
      body.replaceChildren(
        el('div', { class: 'empty' }, 'No sessions yet. Your first one will show up here.'),
        el('div', { class: 'history__actions' }, [
          action('Import backup', () => fileInput.click())
        ])
      );
      return;
    }

    const s = historyStats(list);

    // A `title` tooltip never shows on a touch screen, so a day is tapped
    // instead, and read back in the line under the grid.
    const dayNote = el('div', { class: 'heat-note' }, 'Tap a day to see it');
    let picked = null;

    function showDay(cell, node) {
      if (picked) picked.classList.remove('is-picked');
      picked = node;
      node.classList.add('is-picked');
      const key = dayKey(cell.ts);
      const count = list.filter((e) => dayKey(e.ts) === key).length;
      const date = new Date(cell.ts).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
      dayNote.textContent = count === 0
        ? `${date} — nothing`
        : `${date} — ${count} ${count === 1 ? 'session' : 'sessions'} · ${mmss(cell.seconds)}`;
    }

    const cells = heatmapData(list).map((cell) => {
      const node = el('div', {
        class: 'heat',
        style: { '--heat': cell.future ? 0.02 : intensity(cell.seconds) }
      });
      if (!cell.future) node.addEventListener('click', () => showDay(cell, node));
      return node;
    });

    const recent = list
      .slice(-RECENT_SHOWN)
      .reverse()
      .map((entry) =>
        el('div', { class: 'log__item' }, [
          el('div', { class: 'log__name' }, getExercise(entry.exercise).name),
          el('div', { class: 'log__when' }, `${relative(entry.ts)} · ${mmss(entry.seconds)}`),
          el(
            'button',
            {
              class: 'log__del',
              type: 'button',
              'aria-label': 'Delete session',
              onclick: () => {
                if (!confirm(`Delete this ${getExercise(entry.exercise).name} session?`)) return;
                list = deleteSession(entry.ts);
                render();
              }
            },
            [icon('close')]
          )
        ])
      );

    // Minutes per exercise, most-breathed first. Only worth a section once
    // there is more than one exercise to compare.
    const breakdown = s.byExercise.length > 1
      ? [
        el('div', { class: 'section-label' }, 'By exercise'),
        el('div', { class: 'log' }, s.byExercise.map(([id, seconds]) =>
          el('div', { class: 'log__item' }, [
            el('div', { class: 'log__name' }, getExercise(id).name),
            el('div', { class: 'log__when' }, `${Math.max(1, Math.round(seconds / 60))} min`)
          ])
        ))
      ]
      : [];

    body.replaceChildren(
      el('div', { class: 'stats' }, [
        stat(s.streak, 'day streak'),
        stat(s.longest, 'best streak'),
        stat(s.totalMinutes, 'minutes'),
        stat(s.sessions, 'sessions')
      ]),
      el('div', { class: 'section-label' }, 'Last 12 weeks'),
      el('div', { class: 'heatmap' }, cells),
      dayNote,
      ...breakdown,
      el('div', { class: 'section-label' },
        list.length > RECENT_SHOWN ? `Recent · ${RECENT_SHOWN} of ${list.length}` : 'Recent'),
      el('div', { class: 'log' }, recent),
      el('div', { class: 'history__actions' }, [
        action('Export', () => exportBackup(list, app.settings)),
        action('Import', () => fileInput.click()),
        action('Clear', () => {
          if (!confirm('Delete all session history? This cannot be undone.')) return;
          clearHistory();
          list = [];
          render();
        })
      ]),
      el('div', { class: 'footnote' }, 'Export on one device, import on another to move your history across.')
    );
  }

  render();

  return { el: root };
}
