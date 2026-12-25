/** EvalNet dashboard. Values from the network are only ever set as text. */

const CHAINS = { 1: 'Stellar', 2: 'Base Sepolia', 3: 'Solana devnet', 4: 'Web2' };
const TIERS = { 1: 'Low (4 judges)', 2: 'Medium (7 judges)', 3: 'High (10 judges)' };
const OUTCOMES = { 1: ['Pass', 'pass'], 2: ['Fail', 'fail'], 3: ['Inconclusive', ''] };
const PHASES = {
  Seeding: 'Waiting for the draw',
  Bonding: 'Judges posting bonds',
  Committing: 'Judges voting',
  Revealing: 'Votes being opened',
  Finalized: 'Finished',
  Cancelled: 'Cancelled',
};
/** Each problem, and the part of EvalNet that solves it. */
const WHY = [
  ['One agent decides, or is corrupted', 'BFT consensus', 'AI judges vote in secret, and more than two thirds must agree.'],
  ['The seller picks the judge', 'Verifiable random draw', 'A Stellar contract draws the judges. Anyone can repeat the draw.'],
  ['Buyer and seller are on different chains', 'Circle CCTP', 'USDC goes from the buyer’s escrow to the seller’s own chain.'],
];
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const main = document.getElementById('main');

/** h('p', {class: 'x'}, 'text', node, …): text children stay text. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (typeof v === 'function') el.addEventListener(k, v);
    else if (v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== undefined && c !== null));
  return el;
}

async function api(path, init) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error?.message ?? `The server answered ${res.status}`);
  return body;
}

const short = (s) => (s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-6)}` : s);
const when = (iso) =>
  new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const code = (s) => h('code', { title: s }, short(s));
/** Links only to known explorers, so a stored value cannot name its own scheme. */
const out = (url, ...text) =>
  /^https:\/\/(stellar\.expert|sepolia\.basescan\.org|explorer\.solana\.com)\//.test(url)
    ? h('a', { href: url, rel: 'noreferrer', target: '_blank' }, ...text)
    : h('span', null, ...text);
const tx = (hash, text) => out(`${EXPLORER}/tx/${hash}`, text);

/** Committee size and votes needed per tier: n = 3f + 1 judges, 2f + 1 votes. */
const BFT = { 1: [4, 3, 1], 2: [7, 5, 2], 3: [10, 7, 3] };

/** The committee's seats. A seat is a ballot in the order it was sealed, never a named judge. */
function votePanel(c) {
  const [size, needed, faults] = BFT[c.tier] ?? BFT[1];
  const sealed = c.events.filter((e) => e.type === 'committed');
  const opened = c.events.filter((e) => e.type === 'revealed');
  const seats = Array.from({ length: Math.max(size, c.members.length) }, (_, i) => {
    const vote = opened.find((e) => e.nullifier === sealed[i]?.nullifier)?.vote;
    const [text, cls] =
      vote === 1 ? ['Approve', 'pass'] : vote === 0 ? ['Reject', 'fail'] : sealed[i] ? ['Sealed', 'sealed'] : ['Waiting', ''];
    return h('li', { class: cls }, text);
  });
  const most = Math.max(c.approve ?? 0, c.reject ?? 0);
  const odd = opened.length - most;
  let line = `${sealed.length} of ${size} votes sealed. ${needed} matching votes decide.`;
  if (c.outcome === 1 || c.outcome === 2) {
    line = `${most} of ${size} agree, and ${needed} are enough: ${c.outcome === 1 ? 'the work passes' : 'the work fails'}.`;
    if (odd > 0) line += odd === 1 ? ' The judge that disagreed lost its bond.' : ` The ${odd} judges that disagreed lost their bonds.`;
  } else if (c.outcome === 3) line = `No side reached ${needed} votes, so nothing is approved.`;
  else if (c.phase === 'Cancelled') line = 'The case was cancelled.';
  else if (sealed.length === 0) line = c.members.length === 0 ? 'Drawing the judges.' : `${size} judges are reading the work. ${needed} matching votes decide.`;
  return { size, needed, faults, node: h('div', { class: 'bft' }, h('ol', { class: 'seats', 'aria-label': 'Votes' }, seats), h('p', null, line)) };
}

/** The draw must happen within 24 ledgers, about two minutes. After ten it never will. */
const DRAW_OVER_MS = 10 * 60_000;

function verdictTag(c) {
  const opened = c.opened_at ?? c.events?.[0]?.at;
  const expired = c.phase === 'Seeding' && Date.now() - Date.parse(opened) > DRAW_OVER_MS;
  const [text, cls] = OUTCOMES[c.outcome] ?? [expired ? 'Expired before the draw' : (PHASES[c.phase] ?? c.phase), ''];
  return h('span', { class: `tag ${cls}` }, text);
}
const table = (label, heads, rows) =>
  h(
    'div',
    { class: 'panel scroll', tabindex: '0', role: 'region', 'aria-label': label },
    h(
      'table',
      null,
      h('thead', null, h('tr', null, heads.map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', null, rows),
    ),
  );
const row = (...cells) => h('tr', null, cells.map((c) => h('td', null, c)));

let infoOnce;
const info = () => (infoOnce ??= api('/v1/info').catch((e) => ((infoOnce = undefined), Promise.reject(e))));

// ---- pages ----

async function casesPage() {
  const { cases } = await api('/v1/cases');
  const rows = cases.map((c) =>
    row(
      h('a', { class: 'row', href: `#/case/${encodeURIComponent(c.case_id)}` }, `Case ${c.case_id}`),
      verdictTag(c),
      c.outcome === undefined ? '–' : `${c.approve} approve, ${c.reject} reject`,
      CHAINS[c.job_ref?.chain] ?? '–',
      h('span', { class: 'nowrap' }, c.opened_at ? when(c.opened_at) : '–'),
    ),
  );
  return [
    h('h1', null, 'The multi-agent consensus layer that evaluates agent work on any chain'),
    h('p', null, 'In agent marketplaces, often one agent decides whether the seller’s work is good. EvalNet replaces it with a committee.'),
    h('div', { class: 'why' }, WHY.map(([problem, name, answer]) =>
      h('section', { class: 'panel' }, h('p', { class: 'muted' }, problem), h('h2', null, name), h('p', null, answer)))),
    h('h2', null, 'Real cases on testnet'),
    h('p', { class: 'muted' }, 'Open one to follow it from the draw to the payment, or ',
      h('a', { href: '#/live' }, 'see agents in three places use the same judges'), '.'),
    rows.length === 0
      ? h('p', null, 'No cases yet.')
      : table('Cases', ['Case', 'Verdict', 'Votes', 'Job on', 'Opened'], rows),
  ];
}

async function casePage(id) {
  const [c, { evaluators = [] }] = await Promise.all([
    api(`/v1/cases/${encodeURIComponent(id)}`),
    info(),
  ]);
  const of = (type) => c.events.filter((e) => e.type === type);
  const first = (type) => of(type)[0];
  const step = (name, events, detail) =>
    h('li', { class: events.length > 0 ? 'done' : '' }, h('strong', null, name),
      events.length > 0 ? detail(events) : 'Not yet');
  const time = (e) => new Date(e.at).toLocaleTimeString('en-GB');

  const ballots = of('committed').map((sealed) => {
    const opened = of('revealed').find((e) => e.nullifier === sealed.nullifier);
    const paid = of('claimed').find((e) => e.nullifier === sealed.nullifier);
    return row(
      code(sealed.nullifier),
      tx(sealed.tx, time(sealed)),
      opened
        ? [h('span', { class: `tag ${opened.vote === 1 ? 'pass' : 'fail'}` }, opened.vote === 1 ? 'Approve' : 'Reject'), ' ',
          tx(opened.tx, time(opened))]
        : 'Sealed',
      paid ? tx(paid.tx, 'Into the pool') : '–',
    );
  });
  const committee = c.members.map((address) => {
    const e = evaluators.find((x) => x.address === address);
    const bond = of('bonded').find((x) => x.operator === address);
    return row(
      h('span', null, e?.model ?? 'Unknown model'),
      out(`${EXPLORER}/account/${address}`, code(address)),
      bond ? tx(bond.tx, 'Posted') : 'Not posted',
    );
  });
  const verdict = first('verdict');
  const bft = votePanel(c);
  const end = verdict ?? first('cancelled');

  return [
    h('h1', null, `Case ${c.case_id}`),
    h(
      'div',
      { class: 'panel verdict' },
      verdictTag(c),
      c.outcome === undefined
        ? undefined
        : h(
            'dl',
            { class: 'votes' },
            [['Approve', c.approve], ['Reject', c.reject], ['No vote', c.abstain]].map(([k, v]) =>
              h('div', null, h('dt', null, k), h('dd', null, String(v)))),
          ),
      c.attestation
        ? h('a', { href: `#/check/${encodeURIComponent(c.case_id)}` }, 'Check the signed verdict')
        : undefined,
    ),
    h(
      'ol',
      { class: 'steps' },
      step('Opened', of('opened'), ([e]) => tx(e.tx, time(e))),
      step('Committee drawn', of('selected'), (e) => tx(e.at(-1).tx, time(e.at(-1)))),
      step('Votes sealed', of('committed'), (e) => `${e.length} of ${c.members.length}`),
      step('Votes opened', of('revealed'), (e) => `${e.length} of ${c.members.length}`),
      step(c.phase === 'Cancelled' ? 'Cancelled' : 'Verdict', end ? [end] : [], ([e]) => tx(e.tx, time(e))),
    ),
    h('h2', null, 'How the judges reached it'),
    h('div', { class: 'panel vote' }, bft.node,
      h('p', { class: 'muted' }, `With ${bft.size} judges, ${bft.faults} can be wrong, offline or bribed and the honest majority still decides.`)),
    h('h2', null, 'Ballots'),
    h(
      'p',
      { class: 'muted' },
      'Each ballot carries a zero-knowledge proof that a committee member cast it, without showing which one. ' +
        'Payouts go into a shared pool and are withdrawn privately.',
    ),
    ballots.length === 0
      ? h('p', null, 'No ballots yet.')
      : table('Ballots', ['Anonymous ballot', 'Sealed', 'Opened', 'Payout'], ballots),
    h(
      'div',
      { class: 'columns' },
      h('section', null, h('h2', null, 'Committee'),
        committee.length === 0 ? h('p', null, 'Not drawn yet.') : table('Committee', ['Declared model', 'Account', 'Bond'], committee)),
      h(
        'section',
        null,
        h('h2', null, 'Job'),
        h(
          'dl',
          { class: 'panel facts' },
          [
            ['Job on', CHAINS[c.job_ref?.chain] ?? '–'],
            ['Contract or site', c.job_ref ? h('code', null, c.job_ref.contract) : '–'],
            ['Job id', c.job_ref ? h('code', null, c.job_ref.job_id) : '–'],
            ['Committee size', TIERS[c.tier] ?? '–'],
            ['Judged by', out(`${EXPLORER}/contract/${c.contract}`, code(c.contract))],
          ].map(([k, v]) => [h('dt', null, k), h('dd', null, v)]),
        ),
        c.links
          ? [h('h2', null, 'Around this case'),
            h('ul', { class: 'panel links' }, c.links.map((l) => h('li', null, out(l.url, l.label))))]
          : undefined,
      ),
    ),
  ];
}

const LANE_STATUS = {
  running: ['Running', ''],
  paid: ['Seller paid', 'pass'],
  refunded: ['Buyer refunded', 'fail'],
  passed: ['Signed: pass', 'pass'],
  rejected: ['Signed: fail', 'fail'],
  inconclusive: ['Signed: inconclusive', ''],
  failed: ['Stopped by an error', ''],
};

async function livePage() {
  const run = await api('/v1/live');
  const cases = await Promise.all(
    run.lanes.map((l) => (l.case_id ? api(`/v1/cases/${encodeURIComponent(l.case_id)}`).catch(() => undefined) : undefined)),
  );
  return [
    h('h1', null, 'Agents in different places, one set of judges'),
    h('p', { class: 'muted' },
      'Each buyer agent hired a seller agent where it lives. All the work goes to the same judges, ' +
        'Stellar counts the votes, and the verdict goes back to each place.'),
    run.faulty_judge || run.note
      ? h('p', { class: 'panel note' },
          run.faulty_judge ? [h('strong', null, 'Fault drill: '), 'one of the four judges is set to vote the wrong way on every job. '] : undefined,
          run.note)
      : undefined,
    h('div', { class: 'lanes' }, run.lanes.map((l, i) => {
      const [text, cls] = LANE_STATUS[l.status] ?? [l.status, ''];
      return h('section', { class: 'panel lane' },
        h('h2', null, l.place),
        h('p', null, `${l.buyer} hires ${l.seller}`),
        h('h3', null, l.title),
        h('blockquote', null, l.work),
        h('h3', null, 'Judges'),
        cases[i] ? votePanel(cases[i]).node : h('p', { class: 'muted' }, l.status === 'failed' ? 'No case was opened.' : 'No case yet.'),
        h('p', { class: 'outcome' }, h('span', { class: `tag ${cls}` }, text), ' ',
          cases[i] ? h('a', { href: `#/case/${encodeURIComponent(l.case_id)}` }, 'See the case') : undefined),
        h('h3', null, 'What happened'),
        h('ol', { class: 'events' }, l.steps.map((s) => h('li', null, s.url ? out(s.url, s.text) : s.text))));
    })),
    h('p', { class: 'muted' },
      `Started ${when(run.started_at)}. The agents are scripts with fixed work. The payments, votes and settlements are real testnet transactions.`),
  ];
}

async function evaluatorsPage() {
  const { evaluators, contracts, base } = await info();
  const rows = evaluators.map((e) =>
    row(e.model, e.family, out(`${EXPLORER}/account/${e.address}`, code(e.address)),
      e.retired ? 'Retired' : 'Active'));
  const facts = [
    ...Object.entries(contracts).map(([name, id]) => [name, out(`${EXPLORER}/contract/${id}`, h('code', null, id))]),
    ...Object.entries(base ?? {}).map(([name, a]) =>
      [`Base ${name}`, out(`https://sepolia.basescan.org/address/${a}`, h('code', null, a))]),
  ];
  return [
    h('h1', null, 'Evaluators'),
    h(
      'p',
      { class: 'muted' },
      'A committee never seats more judges of one model family than it can afford to have wrong. ' +
        'The EvalNet team runs these demo evaluators; model and family are declared, not proven.',
    ),
    table('Evaluators', ['Model', 'Family', 'Account', 'Status'], rows),
    h('h2', null, 'Contracts'),
    h('dl', { class: 'panel facts' }, facts.map(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
  ];
}

const TRIAL_STATUS = {
  running: ['Running', ''],
  paid: ['Seller paid', 'pass'],
  refunded: ['Buyer refunded', 'fail'],
  failed: ['Stopped by an error', ''],
};

async function tryPage(id) {
  if (id) {
    const t = await api(`/v1/samples/${encodeURIComponent(id)}`);
    const [text, cls] = TRIAL_STATUS[t.status];
    return [
      h('h1', null, t.sample === 'good' ? 'Trying a good delivery' : 'Trying a bad delivery'),
      h('div', { class: 'panel verdict', role: 'status' },
        h('span', { class: `tag ${cls}` }, text),
        t.case_id
          ? h('a', { href: `#/case/${encodeURIComponent(t.case_id)}` }, t.status === 'running' ? 'Watch the judges' : 'See the votes')
          : undefined),
      h('ol', { class: 'panel log' }, t.steps.map((s) =>
        h('li', null, h('time', { datetime: s.at }, new Date(s.at).toLocaleTimeString('en-GB')),
          s.tx ? tx(s.tx, s.text) : h('span', null, s.text)))),
      t.status === 'running'
        ? h('p', { class: 'muted' }, 'This runs on Stellar testnet and usually takes three to ten minutes.')
        : h('p', null, h('a', { href: '#/try' }, 'Try another')),
    ];
  }
  const { brief, samples } = await api('/v1/samples');
  const error = h('p', { role: 'alert' });
  const start = (name) => async (event) => {
    event.target.disabled = true;
    try {
      const t = await api('/v1/samples', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sample: name }),
      });
      location.hash = `#/try/${t.id}`;
    } catch (e) {
      error.textContent = `Could not start: ${e.message}.`;
      event.target.disabled = false;
    }
  };
  return [
    h('h1', null, 'Try a case'),
    h('p', { class: 'muted' }, 'A buyer puts 5 test XLM in escrow for the job below. Pick what the seller delivers, and the judges decide who gets the money.'),
    h('h2', null, `The brief: ${brief.title}`),
    h('ul', null, brief.criteria.map((c) => h('li', null, c))),
    h('div', { class: 'samples' }, samples.map((s) =>
      h('section', { class: 'panel' }, h('h2', null, s.label), h('p', null, s.work),
        h('button', { type: 'button', click: start(s.name) }, 'Send to the judges')))),
    error,
  ];
}

const ONCHAIN = {
  match: 'The contract on Stellar holds the same verdict, votes and job.',
  mismatch: 'The contract on Stellar does not confirm this verdict.',
  unavailable: 'Stellar could not be read just now, so only the signatures were checked.',
  not_checked: 'The contract was not asked, because the signatures already failed.',
};

async function checkPage(id) {
  const loaded = id ? await api(`/v1/cases/${encodeURIComponent(id)}`) : undefined;
  const result = h('div', { role: 'status' });
  const input = h('textarea', { id: 'att', spellcheck: 'false', 'aria-describedby': 'att-help' });
  if (loaded?.attestation) input.value = JSON.stringify(loaded.attestation, null, 2);

  const show = (cls, title, ...rest) =>
    result.replaceChildren(h('div', { class: 'panel result' }, h('span', { class: `tag ${cls}` }, title), ...rest));
  const check = h('button', { class: 'primary', type: 'button', click: run }, 'Check verdict');
  async function run() {
    let att;
    try {
      att = JSON.parse(input.value);
    } catch {
      show('fail', 'Not readable', h('p', null, 'Paste the whole attestation, from the first { to the last }.'));
      return;
    }
    check.disabled = true;
    check.textContent = 'Checking…';
    try {
      const r = await api('/v1/attestations/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(att),
      });
      show(
        r.valid ? 'pass' : 'fail',
        r.valid ? 'Genuine' : 'Not genuine',
        h('ul', null,
          r.valid ? h('li', null, 'Both signatures are from the EvalNet gateway.') : r.reasons.map((x) => h('li', null, x)),
          h('li', null, ONCHAIN[r.onchain] ?? '')),
      );
    } catch (e) {
      show('', 'Could not check', h('p', null, e.message));
    } finally {
      check.disabled = false;
      check.textContent = 'Check verdict';
    }
  }
  const tamper = h('button', {
    type: 'button',
    click: () => {
      try {
        const a = JSON.parse(input.value);
        a.outcome = a.outcome === 'PASS' ? 'FAIL' : 'PASS';
        [a.counts.approve, a.counts.reject] = [a.counts.reject, a.counts.approve];
        input.value = JSON.stringify(a, null, 2);
        void run();
      } catch {
        void run();
      }
    },
  }, 'Flip the verdict and check');

  return [
    h('h1', null, 'Check a verdict'),
    h(
      'p',
      { class: 'muted', id: 'att-help' },
      'A signed verdict can be used on any chain. Paste one to check its signatures and compare it with the contract on Stellar.',
    ),
    h('label', { for: 'att' }, 'Attestation (JSON)'),
    input,
    h('div', { class: 'actions' }, check, tamper),
    result,
  ];
}

// ---- routing ----

let shown = 0;
async function render(focus) {
  const mine = ++shown;
  const [, page = '', id] = (location.hash || '#/').split('/');
  const arg = id === undefined ? undefined : decodeURIComponent(id);
  let content;
  try {
    if (page === 'case' && arg) content = await casePage(arg);
    else if (page === 'live') content = await livePage();
    else if (page === 'try') content = await tryPage(arg);
    else if (page === 'evaluators') content = await evaluatorsPage();
    else if (page === 'check') content = await checkPage(arg);
    else content = await casesPage();
  } catch (e) {
    content = [h('h1', null, 'This page could not be loaded'), h('p', null, e.message),
      h('button', { type: 'button', click: () => render(true) }, 'Try again')];
  }
  if (mine !== shown) return; // the user has moved on
  main.replaceChildren(...content.flat(Infinity).filter(Boolean));
  const current = { live: '#/live', try: '#/try', evaluators: '#/evaluators', check: '#/check' }[page] ?? '#/';
  for (const a of document.querySelectorAll('nav a')) {
    if (a.getAttribute('href') === current) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  document.title = `${main.querySelector('h1').textContent} · EvalNet`;
  if (focus) {
    main.focus({ preventScroll: true });
    scrollTo(0, 0);
  }
}
addEventListener('hashchange', () => render(true));
void render(false);
info().then((i) => (document.getElementById('try-link').hidden = !i.samples)).catch(() => {});
// Open cases move on; a finished page or a form being filled in stays put.
setInterval(() => {
  if (document.hidden || location.hash.startsWith('#/check')) return;
  if (document.activeElement && main.contains(document.activeElement) && document.activeElement !== main) return;
  void render(false);
}, 5_000);
