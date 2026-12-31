// Dashboard. Everything from the API is written with textContent: payloads are
// outside data and never become markup.

const $ = id => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';

const ICONS = {
  check: ['M20 6 9 17l-5-5'],
  clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'M12 7v5l3 2'],
  retry: ['M20 12a8 8 0 1 1-2.34-5.66', 'M20 3v5h-5'],
  alert: ['M12 3.5 2.5 20h19L12 3.5Z', 'M12 10v4.5', 'M12 17.5v.01'],
  shield: ['M12 3 4.5 6v5.5c0 4.7 3.2 8 7.5 9.5 4.3-1.5 7.5-4.8 7.5-9.5V6L12 3Z', 'm9.5 9.5 5 5', 'm14.5 9.5-5 5'],
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  inbox: ['M3 13h5l2 3h4l2-3h5', 'M5.5 5h13L21 13v6H3v-6l2.5-8Z'],
  send: ['M4 11.5 20 4l-5 16-3.5-6.5L4 11.5Z', 'm11.5 13.5 4-4'],
  cut: ['M13 3 5 13h6l-1 8 9-11h-6.5L13 3Z'],
  back: ['M19 12H5', 'm11 6-6 6 6 6']
};

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name === 'class') node.className = value;
    else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const STATUS = {
  queued: { label: 'Queued', tone: 'info', icon: 'inbox' },
  delivering: { label: 'Sending', tone: 'info', icon: 'send' },
  retrying: { label: 'Retrying', tone: 'warn', icon: 'retry' },
  delivered: { label: 'Delivered', tone: 'ok', icon: 'check' },
  dead: { label: 'Dead letter', tone: 'bad', icon: 'alert' }
};

const REJECTIONS = {
  MISSING_SIGNATURE: ['No signature', 401, 'The request carried no signature header.'],
  MALFORMED_SIGNATURE: ['Unreadable signature', 401, 'The signature header did not have the expected form.'],
  SIGNATURE_MISMATCH: ['Signature does not match', 401, 'The body was changed after signing, or the sender used the wrong secret.'],
  TIMESTAMP_OUT_OF_TOLERANCE: ['Old timestamp', 401, 'The signature is genuine but outside the time window, which is what a captured request played back later looks like.'],
  INVALID_JSON: ['Body is not a JSON object', 400, 'The signature was valid but the body could not be read.'],
  JSON_REQUIRED: ['Wrong content type', 415, 'Only application/json is accepted.'],
  BODY_TOO_LARGE: ['Body too large', 413, 'The body passed the 64 KiB limit.'],
  CONFLICT: ['Same event id, different order', 409, 'An event id was reused with other content. The original delivery is unchanged.']
};

const SCHEMES = { hmac: 'HMAC with timestamp', stripe: 'Stripe-style signature', github: 'GitHub-style signature' };
const MAPPINGS = { v1: 'mapping v1 (broken)', v2: 'mapping v2 (repaired)', current: 'current mapping' };
const mappingName = version => MAPPINGS[version] ?? `mapping ${version}`;

const clockFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const time = value => (value ? clockFormat.format(new Date(value)) : '');
const duration = (from, to) => {
  if (!from || !to) return '';
  const ms = new Date(to) - new Date(from);
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
};
const pretty = value => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const orderName = event => event.orderRef ?? event.eventKey;

const state = {
  filter: 'all',
  selected: Number(/^#event=(\d+)$/.exec(location.hash)?.[1]) || null,
  rejected: null,
  stats: null,
  events: [],
  activity: [],
  entries: [],
  detail: null,
  online: true,
  seen: null,
  detailOpen: /^#event=\d+$/.test(location.hash)
};

// Repaint a region only when its data changed, keeping focus and scroll.
const painted = new Map();
function paint(node, key, build) {
  const signature = JSON.stringify(key);
  if (painted.get(node) === signature) return;
  painted.set(node, signature);
  const focused = node.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const { scrollTop } = node;
  node.replaceChildren(...build().filter(Boolean));
  node.scrollTop = scrollTop;
  if (focused) node.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

let toastTimer;
function toast(message, tone = 'info') {
  const node = $('toast');
  node.textContent = message;
  node.dataset.tone = tone;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 3800);
}

async function act(request, done) {
  try {
    const result = await request();
    toast(done(result), 'ok');
  } catch (error) {
    toast(`Not done: ${error.message}`, 'bad');
  }
  await refresh();
}

const narrow = matchMedia('(max-width: 760px)');

// On a phone the delivery takes over the screen, so focus has to follow it.
async function openDetail() {
  state.detailOpen = true;
  await refresh();
  if (!narrow.matches) return;
  scrollTo(0, 0);
  $('detail').focus({ preventScroll: true });
}

async function closeDetail() {
  state.detailOpen = false;
  await refresh();
  $('list').querySelector('[aria-current="true"]')?.focus();
}

function select(id) {
  state.selected = id;
  state.rejected = null;
  if (state.filter === 'rejected') state.filter = 'all';
  history.replaceState(null, '', `#event=${id}`);
  openDetail();
}

function renderHealth() {
  const { stats, online } = state;
  const destination = stats?.demo?.destination ?? stats?.destination.state ?? 'unknown';
  const pill = (tone, text) => h('li', { class: `pill tone-${tone}` }, h('span', { class: 'dot' }), text);
  paint($('health'), [online, destination, stats?.mapping], () => [
    online ? pill('ok', 'Receiver live') : pill('warn', 'Receiver restarting'),
    pill(destination === 'up' ? 'ok' : destination === 'down' ? 'bad' : 'idle',
      `Destination ${destination === 'unknown' ? 'not contacted yet' : destination}`),
    stats && pill(stats.mapping === 'v1' ? 'warn' : 'info', mappingName(stats.mapping).replace(/^./, first => first.toUpperCase()))
  ]);
}

function renderFilters() {
  const { stats } = state;
  if (!stats) return;
  const items = [
    ['all', 'All deliveries', stats.total, 'info'],
    ['delivered', 'Delivered', stats.delivered, 'ok'],
    ['retrying', 'Retrying', stats.retrying, 'warn'],
    ['dead', 'Dead letter', stats.dead, 'bad'],
    ['open', 'In the queue', stats.queued + stats.delivering, 'info'],
    ['duplicates', 'Duplicates ignored', stats.journal.duplicate, 'idle'],
    ['rejected', 'Refused at the door', stats.journal.rejected + stats.journal.conflict, 'idle']
  ];
  paint($('filters'), [state.filter, items], () => items.map(([key, label, count, tone]) => h('button', {
    type: 'button',
    class: `filter tone-${count ? tone : 'idle'}`,
    'aria-pressed': String(state.filter === key),
    'data-key': `filter-${key}`,
    onclick: () => {
      state.filter = key;
      state.detailOpen = false;
      refresh();
    }
  }, h('span', { class: 'count' }, String(count)), h('span', { class: 'label' }, label))));
}

function renderSimulator() {
  const demo = state.stats?.demo;
  const node = $('simulator');
  node.hidden = !demo;
  if (!demo) return;
  const send = (value, label) => h('button', {
    type: 'button', class: 'button', 'data-key': `send-${value}`,
    onclick: () => act(() => api('/api/demo/send', { value }), ({ result }) =>
      `${label}: the receiver answered ${result.status} ${result.body.error ?? result.body.status ?? ''}`.trim())
  }, label);
  const toggle = (action, value, label, pressed, message) => h('button', {
    type: 'button', class: `button toggle${pressed ? ' on' : ''}`, 'data-key': `toggle-${action}`,
    onclick: () => act(() => api(`/api/demo/${action}`, { value }), () => message)
  }, label);

  paint(node, demo, () => [
    h('span', { class: 'simulator-label' }, 'Try it'),
    send('good', 'Send good order'),
    send('duplicate', 'Send duplicate'),
    send('tampered', 'Send tampered'),
    send('stale', 'Replay old request'),
    send('wrong-shape', 'Send wrong shape'),
    h('span', { class: 'simulator-toggles' },
      demo.destination === 'up'
        ? toggle('destination', 'down', 'Take destination down', false, 'The destination now answers 503.')
        : toggle('destination', 'up', 'Bring destination back', true, 'The destination is healthy again.'),
      demo.mapping === 'v1'
        ? toggle('mapping', 'v2', 'Deploy repaired mapping', true, 'Repaired mapping deployed. Replay the dead letters to deliver them.')
        : toggle('mapping', 'v1', 'Roll back to broken mapping', false, 'The broken mapping is active for the Shop API.'))
  ]);
}

function statusChip(status) {
  const meta = STATUS[status];
  return h('span', { class: `chip tone-${meta.tone}` }, icon(meta.icon), meta.label);
}

function subline(event) {
  if (event.reason) return event.reason.message;
  const extra = event.duplicates ? `, ${plural(event.duplicates, 'duplicate')} ignored` : '';
  if (event.status === 'delivered') return `${event.attempts === 1 ? 'Delivered first try' : `Delivered on attempt ${event.attempts}`}${extra}`;
  return 'Waiting for the worker';
}

function visibleEvents() {
  if (state.filter === 'all') return state.events;
  if (state.filter === 'open') return state.events.filter(event => event.status === 'queued' || event.status === 'delivering');
  return state.events.filter(event => event.status === state.filter);
}

function rowButton({ key, tone, glyph, title, tag, sub, side, current, fresh, onclick }) {
  return h('button', {
    type: 'button', class: `row${fresh ? ' is-new' : ''}`, 'data-key': key, 'aria-current': current ? 'true' : undefined, onclick
  },
  h('span', { class: `mark tone-${tone}` }, icon(glyph)),
  h('span', { class: 'row-text' },
    h('span', { class: 'row-top' }, h('span', { class: 'row-title' }, title), tag && h('span', { class: 'row-tag' }, tag)),
    h('span', { class: 'row-sub' }, sub)),
  h('span', { class: 'row-side' }, side));
}

const rejectionOf = entry => REJECTIONS[entry.outcome === 'conflict' ? 'CONFLICT' : entry.code] ?? [entry.code, 400, ''];

function renderList() {
  const node = $('list');
  const demo = Boolean(state.stats?.demo);
  const empty = text => [h('p', { class: 'empty' }, text)];
  const button = $('replay-dead');
  const dead = state.stats?.dead ?? 0;
  button.hidden = dead === 0 || state.filter === 'rejected' || state.filter === 'duplicates';
  button.textContent = `Replay ${plural(dead, 'dead letter')}`;

  if (state.filter === 'rejected') {
    $('list-title').textContent = 'Refused requests';
    paint(node, ['rejected', state.entries, state.rejected], () => (state.entries.length ? state.entries.map(entry => rowButton({
      key: `r-${entry.seq}`, tone: 'bad', glyph: 'shield', title: rejectionOf(entry)[0],
      sub: `${entry.sourceLabel}, HTTP ${rejectionOf(entry)[1]}`, side: h('span', { class: 'when' }, time(entry.at)),
      current: state.rejected === entry.seq,
      onclick: () => { state.rejected = entry.seq; openDetail(); }
    })) : empty('Nothing has been refused.')));
    return;
  }
  if (state.filter === 'duplicates') {
    $('list-title').textContent = 'Duplicates ignored';
    paint(node, ['duplicates', state.entries, state.selected], () => (state.entries.length ? state.entries.map(entry => rowButton({
      key: `d-${entry.seq}`, tone: 'idle', glyph: 'copy', title: entry.orderRef ?? `Delivery ${entry.eventId}`, tag: entry.sourceLabel,
      sub: 'Already stored, so not queued again', side: h('span', { class: 'when' }, time(entry.at)),
      current: state.selected === entry.eventId, onclick: () => select(entry.eventId)
    })) : empty('No sender has repeated itself yet.')));
    return;
  }

  $('list-title').textContent = 'Deliveries';
  const events = visibleEvents();
  const fresh = new Set(state.seen ? events.filter(event => !state.seen.has(event.id)).map(event => event.id) : []);
  paint(node, [state.filter, events, state.selected], () => (events.length ? events.map(event => rowButton({
    key: `e-${event.id}`, tone: STATUS[event.status].tone, glyph: STATUS[event.status].icon,
    title: orderName(event), tag: event.sourceLabel, sub: subline(event),
    side: [h('span', { class: `status tone-${STATUS[event.status].tone}` }, STATUS[event.status].label), h('span', { class: 'when' }, time(event.receivedAt))],
    current: state.selected === event.id, fresh: fresh.has(event.id), onclick: () => select(event.id)
  })) : empty(state.filter === 'all'
    ? (demo ? 'No deliveries yet. Use the buttons above to send one.' : 'No deliveries yet. Send a signed webhook to /hooks/shop.')
    : 'Nothing in this state.')));
  if (state.events.length || state.seen) state.seen = new Set(state.events.map(event => event.id));
}

function firstFailureText(attempt) {
  if (attempt.outcome === 'interrupted') return 'the receiver was stopped mid delivery';
  if (attempt.errorCode === 'TIMEOUT') return 'a timeout';
  if (attempt.errorCode === 'UNREACHABLE') return 'the destination was unreachable';
  if (attempt.errorCode === 'INVALID_PAYLOAD') return 'the payload was refused by the mapping';
  return attempt.statusCode ? `HTTP ${attempt.statusCode}` : 'an earlier failure';
}

function outcomeNote(event) {
  const note = (tone, glyph, title, text) => h('div', { class: `note tone-${tone}` }, icon(glyph), h('div', {}, h('p', { class: 'note-title' }, title), text && h('p', {}, text)));
  const last = event.attemptLog.at(-1);
  if (event.status === 'dead') {
    // Name the fields in the headline; the full sentences are listed with the payloads.
    const fields = event.reason.code === 'INVALID_PAYLOAD' && event.preview?.problems?.map(problem => problem.field).filter(Boolean);
    return note('bad', 'alert', fields?.length ? `Not sent: ${fields.join(' and ')} ${fields.length === 1 ? 'does' : 'do'} not match the contract` : event.reason.message, event.hint);
  }
  if (event.status === 'retrying') {
    return note('warn', 'retry', event.reason.message, `${event.hint ?? ''} Next attempt at ${time(event.nextAttemptAt)}.`.trim());
  }
  if (event.status === 'delivered') {
    const failed = event.attemptLog.find(attempt => attempt.outcome !== 'delivered');
    const repeated = last?.response?.status === 'already_processed';
    if (!failed) return note('ok', 'check', 'Delivered on the first attempt', null);
    return note('ok', 'check', `Delivered on attempt ${last.number}, after ${firstFailureText(failed)}`,
      repeated
        ? 'The destination had already applied this order and recognised the idempotency key, so nothing happened twice.'
        : 'The order was kept the whole time. Nothing had to be sent again by the provider.');
  }
  return note('info', 'inbox', event.status === 'delivering' ? 'Sending to the destination now' : 'Stored and waiting for the worker', 'The signed original is on disk.');
}

function timeline(event) {
  const receipts = {
    accepted: ['info', 'inbox', 'Received', 'Signature verified and saved to disk before answering 202.'],
    duplicate: ['idle', 'copy', 'Sent again by the provider', 'Recognised by its event id and not queued twice.'],
    conflict: ['bad', 'shield', 'Same event id, different order', 'Refused with 409. The original is unchanged.'],
    replayed: ['info', 'retry', 'Replayed by hand', 'Queued again from the stored original.']
  };
  const steps = event.journal.map((entry, index) => {
    const [tone, glyph, title, text] = receipts[entry.outcome];
    return { at: entry.at, order: index / 1000, tone, glyph, title, text };
  });
  for (const attempt of event.attemptLog) {
    const sent = attempt.outcome === 'delivered';
    const tone = sent ? 'ok' : attempt.outcome === 'retry' ? 'warn' : attempt.outcome === 'in_flight' ? 'info' : 'bad';
    const answer = attempt.statusCode ? `HTTP ${attempt.statusCode}` : {
      TIMEOUT: 'timed out', UNREACHABLE: 'no connection', INVALID_PAYLOAD: 'not sent', MAPPING_ERROR: 'not sent', INTERRUPTED: 'interrupted'
    }[attempt.errorCode] ?? 'in flight';
    const facts = [attempt.mapping && mappingName(attempt.mapping), duration(attempt.startedAt, attempt.finishedAt)].filter(Boolean).join(', ');
    let text = attempt.errorDetail ?? '';
    if (sent) text = attempt.response?.status === 'already_processed' ? 'Destination: already applied for this idempotency key.' : 'The destination accepted the order.';
    if (attempt.nextRetryAt) {
      const wait = duration(attempt.finishedAt, attempt.nextRetryAt);
      text = `${text.replace(/\.$/, '')}. Backing off ${wait} before the next try.`;
    }
    steps.push({
      at: attempt.startedAt, order: 1 + attempt.number, tone, glyph: sent ? 'check' : attempt.outcome === 'retry' ? 'retry' : attempt.outcome === 'interrupted' ? 'cut' : attempt.outcome === 'in_flight' ? 'send' : 'alert',
      title: `Attempt ${attempt.number}: ${answer}`, facts, text
    });
  }
  steps.sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order);
  return h('ol', { class: 'timeline' }, steps.map(step => h('li', { class: `step tone-${step.tone}` },
    h('span', { class: 'mark' }, icon(step.glyph)),
    h('div', { class: 'step-text' },
      h('p', { class: 'step-title' }, step.title, step.facts && h('span', { class: 'step-facts' }, step.facts)),
      step.text && h('p', { class: 'step-detail' }, step.text)),
    h('time', { datetime: step.at }, time(step.at)))));
}

function codeFigure(key, title, badge, value, footer) {
  return h('figure', { class: 'code' },
    h('figcaption', {}, h('span', {}, title), badge),
    h('pre', { tabindex: '0', 'data-key': key, 'aria-label': title }, h('code', {}, pretty(value))),
    footer);
}

function problemsFigure(title, problems) {
  return h('figure', { class: 'code' },
    h('figcaption', {}, h('span', {}, title), h('span', { class: 'chip tone-bad' }, 'Nothing sent')),
    h('ul', { class: 'problems' }, problems.map(problem => h('li', {}, icon('alert'), h('span', {}, problem.message)))));
}

function comparison(event) {
  const figures = [codeFigure('received', 'Received, signature verified', null, event.payload)];

  // The first and the latest distinct request show what a fix changed.
  const distinct = new Map();
  for (const attempt of event.attemptLog) {
    if (attempt.request !== null) distinct.set(JSON.stringify([attempt.request, attempt.mapping]), attempt);
  }
  const sent = [...distinct.values()];
  const shown = sent.length > 2 ? [sent[0], sent.at(-1)] : sent;
  for (const attempt of shown) {
    const ok = attempt.outcome === 'delivered';
    const badge = h('span', { class: `chip tone-${ok ? 'ok' : attempt.outcome === 'retry' ? 'warn' : 'bad'}` },
      attempt.statusCode ? `HTTP ${attempt.statusCode}` : attempt.errorCode === 'INTERRUPTED' ? 'Interrupted' : attempt.outcome === 'in_flight' ? 'Sending' : 'No answer');
    const answer = attempt.response && h('p', { class: 'answer' }, `Destination: ${attempt.response.message ?? attempt.response.status ?? pretty(attempt.response)}`);
    figures.push(codeFigure(`sent-${attempt.number}`, `Sent, attempt ${attempt.number} (${attempt.mapping})`, badge, attempt.request, answer));
  }

  const { preview } = event;
  if (preview?.problems) {
    figures.push(problemsFigure(`What ${mappingName(preview.mapping)} says`, preview.problems));
  } else if (preview && JSON.stringify(preview.output) !== JSON.stringify(sent.at(-1)?.request)) {
    figures.push(codeFigure('preview', `A replay would send (${preview.mapping})`, h('span', { class: 'chip tone-info' }, 'Preview'), preview.output));
  }
  return h('div', { class: 'compare' }, figures);
}

function backButton() {
  return h('button', {
    type: 'button', class: 'button small back', 'data-key': 'back', onclick: closeDetail
  }, icon('back'), 'All deliveries');
}

function renderDetail() {
  const node = $('detail');
  if (state.filter === 'rejected') {
    const entry = state.entries.find(item => item.seq === state.rejected);
    paint(node, ['rejected', entry], () => {
      if (!entry) return [h('p', { class: 'empty' }, 'Select a refused request to see why.')];
      const [title, status, text] = rejectionOf(entry);
      return [h('div', { class: 'scroll detail-scroll' },
        backButton(),
        h('div', { class: 'detail-head' }, h('h2', {}, title), h('span', { class: 'chip tone-bad' }, `HTTP ${status}`)),
        h('p', { class: 'meta' }, `${entry.sourceLabel}, ${time(entry.at)}, ${entry.bytes} bytes`),
        h('div', { class: 'note tone-bad' }, icon('shield'), h('div', {}, h('p', { class: 'note-title' }, text),
          h('p', {}, entry.outcome === 'conflict' ? 'Recorded next to the original delivery.' : 'Nothing was queued. Only this line was recorded, not the body.'))))];
    });
    return;
  }

  const event = state.detail;
  paint(node, ['event', event, state.stats?.demo?.mapping], () => {
    if (!event) return [h('p', { class: 'empty' }, 'Select a delivery to see what happened to it.')];
    const label = event.status === 'dead' ? 'Replay' : event.status === 'delivered' ? 'Send again' : 'Retry now';
    const replay = h('button', {
      type: 'button', class: `button${event.status === 'dead' ? ' primary' : ''}`, 'data-key': 'replay',
      disabled: event.status === 'delivering',
      title: event.status === 'delivered' ? 'Sends the same idempotency key, so the destination can ignore it' : undefined,
      onclick: () => act(() => api(`/api/events/${event.id}/replay`, {}), () => `${orderName(event)} queued again.`)
    }, icon('retry'), label);

    return [h('div', { class: 'scroll detail-scroll' },
      backButton(),
      h('div', { class: 'detail-head' }, h('h2', {}, orderName(event)), statusChip(event.status), replay),
      h('p', { class: 'meta' }, [event.sourceLabel, event.eventKey, `received ${time(event.receivedAt)}`, SCHEMES[event.signatureScheme]].join(' · ')),
      outcomeNote(event),
      h('h3', {}, 'What happened'),
      timeline(event),
      h('h3', {}, new Set(event.attemptLog.map(attempt => attempt.mapping).filter(Boolean)).size > 1 ? 'Before and after the mapping fix' : 'Received and sent'),
      comparison(event))];
  });
}

function activityText(entry) {
  const who = entry.orderRef ?? (entry.eventId ? `Delivery ${entry.eventId}` : entry.sourceLabel);
  if (entry.kind === 'attempt') {
    const code = entry.statusCode ?? { TIMEOUT: 'timeout', UNREACHABLE: 'no connection', INVALID_PAYLOAD: 'invalid payload' }[entry.code] ?? entry.code;
    if (entry.outcome === 'delivered') return ['ok', 'check', `${who} delivered`, `HTTP ${entry.statusCode}, attempt ${entry.attempt}`];
    if (entry.outcome === 'retry') return ['warn', 'retry', `${who} will retry`, `Attempt ${entry.attempt} got ${code}`];
    if (entry.outcome === 'interrupted') return ['bad', 'cut', `${who} interrupted`, 'The receiver stopped mid delivery'];
    return ['bad', 'alert', `${who} to dead letter`, `Attempt ${entry.attempt}: ${code}`];
  }
  if (entry.outcome === 'accepted') return ['info', 'inbox', `${who} received`, `${entry.sourceLabel}, signature verified`];
  if (entry.outcome === 'duplicate') return ['idle', 'copy', `${who} sent twice`, 'Duplicate ignored'];
  if (entry.outcome === 'replayed') return ['info', 'retry', `${who} replayed`, 'Queued again by hand'];
  if (entry.outcome === 'note') return ['info', 'cut', entry.detail, entry.sourceLabel];
  const [title, status] = rejectionOf(entry);
  return ['bad', 'shield', `${entry.sourceLabel} request refused`, `${title} (${status})`];
}

function renderActivity() {
  paint($('activity'), state.activity, () => (state.activity.length ? [h('ul', { class: 'feed' }, state.activity.map(entry => {
    const [tone, glyph, title, text] = activityText(entry);
    const body = [
      h('span', { class: `mark tone-${tone}` }, icon(glyph)),
      h('span', { class: 'row-text' }, h('span', { class: 'feed-title' }, title), h('span', { class: 'row-sub' }, text)),
      h('time', { datetime: entry.at }, time(entry.at))
    ];
    return h('li', {}, entry.eventId
      ? h('button', { type: 'button', class: 'feed-item', 'data-key': `a-${entry.kind}-${entry.seq}`, onclick: () => select(entry.eventId) }, body)
      : h('div', { class: 'feed-item' }, body));
  }))] : [h('p', { class: 'empty' }, 'Every receipt and attempt appears here.')]));
}

function render() {
  renderHealth();
  renderFilters();
  renderSimulator();
  renderList();
  renderDetail();
  renderActivity();
  $('workspace').classList.toggle('show-detail', state.detailOpen);
  document.body.classList.toggle('show-detail', state.detailOpen);
}

let generation = 0;
async function refresh() {
  const mine = ++generation;
  try {
    const [stats, { events }, { activity }] = await Promise.all([api('/api/stats'), api('/api/events?limit=200'), api('/api/activity?limit=60')]);
    let entries = [];
    if (state.filter === 'rejected') {
      const [refused, conflicts] = await Promise.all([api('/api/journal?outcome=rejected'), api('/api/journal?outcome=conflict')]);
      entries = [...refused.entries, ...conflicts.entries].sort((a, b) => b.seq - a.seq);
    } else if (state.filter === 'duplicates') {
      ({ entries } = await api('/api/journal?outcome=duplicate'));
    }
    if (mine !== generation) return;
    Object.assign(state, { stats, events, activity, entries, online: true });
    if (state.filter === 'rejected' && !entries.some(entry => entry.seq === state.rejected)) state.rejected = entries[0]?.seq ?? null;

    // Start on the delivery that most needs a look.
    state.selected ??= (events.find(event => event.status === 'dead') ?? events[0])?.id ?? null;
    // An id from an old link or an earlier database is dropped, not an outage.
    const detail = state.selected ? await api(`/api/events/${state.selected}`).catch(error => {
      if (error.message !== 'NOT_FOUND') throw error;
      state.selected = null;
      return null;
    }) : null;
    if (mine !== generation) return;
    state.detail = detail;
  } catch {
    if (mine !== generation) return;
    state.online = false;
  }
  render();
}

$('replay-dead').addEventListener('click', () => act(() => api('/api/dead-letters/replay', {}), result => `${plural(result.replayed, 'dead letter')} queued again.`));

// Arrow keys walk the delivery list.
$('list').addEventListener('keydown', event => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const rows = [...$('list').querySelectorAll('.row')];
  const next = rows[rows.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1)];
  if (next) {
    event.preventDefault();
    next.focus();
  }
});

addEventListener('hashchange', () => {
  const id = Number(/^#event=(\d+)$/.exec(location.hash)?.[1]);
  if (id) select(id);
});

async function poll() {
  try {
    if (!document.hidden) await refresh();
  } finally {
    setTimeout(poll, 1000);
  }
}
poll();
