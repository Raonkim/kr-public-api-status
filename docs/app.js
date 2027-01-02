// 상태판 렌더링. 데이터는 같은 저장소의 data/ 아래 JSON만 읽는다.
import { currentState, staleThresholdMs, isNeverHere, groupStates, countStates } from './state.js';

const LABEL = {
  up: '응답함', flaky: '일시 실패', down: '응답 없음', changed: '형식 변경', retired: '폐기됨', denied: '접근 거부',
  never: '7일간 성공 없음', stale: '측정 중단', invalid: '측정 무효', none: '측정 없음',
};
const LONG = { u: 'up', d: 'down', s: 'down', r: 'retired', c: 'changed', x: 'denied' };
const SPARK = 48; // 최근 48회

const $ = (id) => document.getElementById(id);
function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text !== undefined && text !== null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

async function getJson(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${path} ${res.status}`);
  return res.json();
}

function kst(iso) {
  return new Date(iso).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' });
}

function uptime(id, runs) {
  const valid = runs.filter((x) => x.v && x.r[id]);
  if (valid.length === 0) return null;
  const up = valid.filter((x) => x.r[id][0] === 'u').length;
  return { pct: (up / valid.length) * 100, n: valid.length };
}

function spark(target, loc) {
  const id = target.id;
  const wrap = el('span', null, 'spark');
  wrap.setAttribute('aria-hidden', 'true');
  for (const run of loc.history.runs.slice(-SPARK)) {
    const v = run.r[id];
    let cls = !run.v ? 'invalid' : v ? LONG[v[0]] : 'none';
    // 이 해외 위치에서 7일 내내 실패한 대상의 칸은 회색으로 그린다.
    if (['down', 'changed', 'denied'].includes(cls) && isNeverHere(loc, target)) cls = 'never';
    const cell = el('i', null, cls);
    cell.title = `${kst(run.t)} ${run.v ? (LABEL[cls] ?? '-') : '측정 무효 회차'}${v ? ` ${v[1]}ms` : ''}`;
    wrap.append(cell);
  }
  return wrap;
}

// 같은 게이트웨이(apis.data.go.kr)를 거치는 서비스들은 키 없이 재면 같은 신호를 낸다. 한 행으로 묶고,
// 서비스별로 다른 것(폐기·형식 변경 등)만 따로 적는다.
const GATEWAY = '공공데이터포털 게이트웨이';

function gatewayCell(members, loc) {
  const { states, major } = groupStates(members, loc);
  const rep = states.find((x) => x.state === major).t;
  const td = cell(rep, loc);
  const up = states.filter((x) => x.state === 'up').length;
  const odd = states.filter((x) => x.state !== major);
  td.append(el('div', `서비스 ${members.length}개 중 ${up}개 응답함`, 'up7'));
  for (const x of odd) td.append(el('div', `${x.t.name}: ${LABEL[x.state]}`, 'reason'));
  return td;
}

// 표 위 한 줄 요약(측정 위치마다)
function summaryLine(rows, gateway, loc) {
  const count = countStates(rows, gateway, loc);
  const order = ['up', 'flaky', 'down', 'never', 'denied', 'changed', 'retired', 'stale', 'invalid', 'none'];
  return order.filter((k) => count.get(k)).map((k) => `${LABEL[k]} ${count.get(k)}`).join(' · ');
}

const CLOUD = { azure: 'Azure', aws: 'AWS' };

// 누적 도달률 안내(측정 위치마다)
function reachLine(loc) {
  const c = loc.reach;
  if (!c?.runs) return null;
  const since = new Date(c.since).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium' });
  const head = `${loc.label}: ${since}부터 ${c.runs.toLocaleString('ko-KR')}회 측정.`;
  if (!c.massRuns) return head;
  const clouds = Object.keys(CLOUD).filter((k) => c.clouds?.[k]?.runs).map((k) => `${CLOUD[k]} ${c.clouds[k].runs.toLocaleString('ko-KR')}회 중 ${c.clouds[k].massRuns}회`);
  return `${head} 그중 ${c.massRuns}회(${Math.round((c.massRuns / c.runs) * 100)}%)는 한국 쪽 여러 곳이 한꺼번에 막힌 회차라, 아래 '누적'에서 뺐습니다.${clouds.length > 1 ? ` 측정 서버가 있던 클라우드로 나누면 ${clouds.join(', ')}입니다.` : ''}`;
}

function cell(target, loc) {
  const td = el('td');
  const { state, r } = currentState(target, loc);
  td.append(el('span', LABEL[state], `badge ${state}`));
  if (r && state !== 'stale') td.append(el('span', ` ${r.ms.toLocaleString('ko-KR')}ms`, 'ms'));
  const u = uptime(target.id, loc.history.runs);
  td.append(el('div', u ? `최근 ${u.n}회 중 ${Math.round((u.pct * u.n) / 100)}회 응답` : '이력 없음', 'up7'));
  const c = loc.reach?.targets?.[target.id];
  if (c?.n) td.append(el('div', `누적 ${c.u.toLocaleString('ko-KR')}/${c.n.toLocaleString('ko-KR')}회 (${Math.floor((c.u / c.n) * 100)}%)`, 'up7'));
  td.append(spark(target, loc));
  if (r?.reason && state !== 'up' && state !== 'stale') td.append(el('div', r.reason, 'reason'));
  if (r?.schemaChangedAt) td.append(el('div', `구조 변경 ${kst(r.schemaChangedAt)}`, 'reason'));
  return td;
}

const INVALID_WHY = (x) => (x.invalidReason === 'mass-connect-failure' ? '여러 곳이 한꺼번에 연결되지 않아' : '측정 쪽 회선 문제로');

async function main() {
  const [targets, locations] = await Promise.all([getJson('data/targets.json'), getJson('data/locations.json')]);
  const locs = [];
  for (const l of locations) {
    try {
      const [latest, history] = await Promise.all([getJson(`data/${l.id}/latest.json`), getJson(`data/${l.id}/history.json`)]);
      const limit = staleThresholdMs(history.runs);
      const age = (x) => Date.now() - new Date(x.measuredAt).getTime();
      const stale = age(latest) > limit;
      // 마지막 회차가 무효면 바로 앞의 유효한 측정을 보여 준다. 그것도 오래됐으면 '측정 무효'로 둔다.
      const valid = latest.valid || stale ? null : await getJson(`data/${l.id}/valid.json`).catch(() => null);
      const shown = valid && age(valid) <= limit ? valid : latest;
      const reach = await getJson(`data/${l.id}/reach.json`).catch(() => null);
      locs.push({ ...l, scope: latest.scope || l.scope, latest: shown, skipped: shown === latest ? null : latest, history, reach, stale });
    } catch { /* 아직 측정 기록이 없는 위치는 건너뛴다 */ }
  }
  if (locs.length === 0) { $('updated').textContent = '아직 측정 기록이 없습니다.'; return; }

  $('updated').textContent = locs.map((l) => {
    let s = `${l.label}: 마지막 측정 ${kst(l.latest.measuredAt)}`;
    if (l.skipped) s += ` (그 뒤 ${kst(l.skipped.measuredAt)} 측정은 ${INVALID_WHY(l.skipped)} 무효라, 바로 앞의 유효한 측정을 보여 줍니다)`;
    else if (l.stale) s += ' (측정이 멈춘 상태입니다. 아래 상태는 현재가 아닙니다)';
    else if (!l.latest.valid) s += ` (${INVALID_WHY(l.latest)} 이번 회차는 무효)`;
    return s;
  }).join(' · ');
  $('overseas-only').hidden = !locs.every((l) => l.scope === 'overseas');

  // 게이트웨이 서비스는 대표 1행으로 센다
  const gateway = targets.targets.filter((t) => t.group === GATEWAY);
  const rows = targets.targets.filter((t) => t.group !== GATEWAY);
  $('summary').textContent = locs.map((l) => `${l.label}${l.skipped ? ` (${kst(l.latest.measuredAt)} 측정 기준)` : ''} — ${summaryLine(rows, gateway, l)}`).join(' / ');

  $('reach').textContent = locs.map(reachLine).filter(Boolean).join(' ');

  const head = el('tr');
  head.append(el('th', 'API'), el('th', '단계'));
  for (const l of locs) head.append(el('th', l.label));
  $('board-head').replaceChildren(head);

  const body = $('board-body');
  body.replaceChildren();
  if (gateway.length) {
    const tr = el('tr', null, 'group');
    const th = el('th', GATEWAY);
    th.colSpan = 2 + locs.length;
    tr.append(th);
    body.append(tr);
    const row = el('tr');
    const name = el('td');
    name.append(el('div', 'apis.data.go.kr', 'name'),
      el('div', `대표 서비스 ${gateway.length}개로 확인: ${gateway.map((t) => t.name).join(', ')}. 키 없이는 서비스별 상태가 아니라 게이트웨이 상태와 폐기 여부만 보입니다.`, 'org'));
    row.append(name, el('td', 'L2', 'level'));
    for (const l of locs) row.append(gatewayCell(gateway, l));
    body.append(row);
  }
  let group = null;
  for (const t of targets.targets.filter((x) => x.group !== GATEWAY)) {
    if (t.group !== group) {
      group = t.group;
      const tr = el('tr', null, 'group');
      const th = el('th', group);
      th.colSpan = 2 + locs.length;
      tr.append(th);
      body.append(tr);
    }
    const tr = el('tr');
    const name = el('td');
    name.append(el('div', t.name, 'name'), el('div', t.org, 'org'));
    tr.append(name, el('td', t.level, 'level'));
    for (const l of locs) tr.append(cell(t, l));
    body.append(tr);
  }
}

main().catch(() => { $('updated').textContent = '측정 결과를 불러오지 못했습니다.'; });
