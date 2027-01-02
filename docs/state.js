// 화면에 보일 상태를 정한다. 브라우저와 Node 테스트가 같이 쓴다.

// 이 측정 위치의 이력(7일) 전체에서 한 번도 성공하지 못한 대상인지. 실패 이유(시간 초과·5xx 등)는 가리지 않는다.
// 해외에서는 502를 돌려주는 식으로 막는 곳도 있어, 이유로 나누면 막힌 곳이 '응답 없음'(장애)처럼 보인다.
// 대신 이름을 '7일간 성공 없음'으로 적어, 해외 접속 제한인지 긴 장애인지 단정하지 않는다.
export function neverSucceeded(targetId, runs, minRuns = 6) {
  const seen = (runs || []).filter((r) => r.v && r.r[targetId]);
  return seen.length >= minRuns && seen.every((r) => r.r[targetId][0] !== 'u');
}

// 해외 측정에만 쓴다. 국내 측정에서 7일 내내 실패했다면 그것은 장애이므로 '응답 없음'으로 둔다.
export function isNeverHere(loc, target) {
  return loc.scope === 'overseas' && neverSucceeded(target.id, loc.history?.runs);
}

// 그 서버에서만 막히는 것을 다른 국내 회선과 비교해 확인한 대상(loc.blocked). 서버가 한 번도 답하지 않은 동안만
// 장애와 나눠 보인다. 5xx라도 답했거나(s) 누적 성공이 있으면 막힌 것이 아니다.
export function isBlockedHere(loc, target) {
  if (!loc.blocked?.includes(target.id) || loc.reach?.targets?.[target.id]?.u || loc.reach?.targets?.[target.id]?.s) return false;
  const seen = (loc.history?.runs || []).filter((r) => r.v && r.r[target.id]);
  return seen.length > 0 && seen.every((r) => ['d', 'n'].includes(r.r[target.id][0]));
}

// 이름 서버(DNS)에서 주소를 받지 못해 접속해 보지도 못한 경우. 다른 회선에서는 정상일 수 있어 장애로 세지 않는다.
// 2027-01-02 NEIS가 그랬다: 측정 서버 두 곳과 해외 공용 DNS는 주소를 못 받았고, 한국 가정 회선은 정상이었다.
export const isDnsFailure = (r) => r.status === 'down' && /\((EAI_AGAIN|ENOTFOUND)\)$/.test(r.reason || '');

// 두 번 연속 실패해야 '응답 없음'. 무효 회차는 건너뛰고 바로 앞의 유효한 회차와 비교한다.
export function currentState(target, loc) {
  if (loc.stale) return { state: 'stale' };
  if (!loc.latest.valid) return { state: 'invalid' };
  const r = loc.latest.results.find((x) => x.id === target.id);
  if (!r) return { state: 'none' };
  if (r.status === 'down' && isBlockedHere(loc, target)) return { state: 'blocked', r };
  if (isDnsFailure(r)) return { state: 'dns', r };
  // 막는 방식이 회차마다 다를 수 있어(시간 초과·502·302) 이유보다 '성공이 없었다'를 먼저 본다. 폐기 응답만은 그대로 보인다.
  if (r.status !== 'up' && r.status !== 'retired' && isNeverHere(loc, target)) return { state: 'never', r };
  if (r.status !== 'down') return { state: r.status, r };
  const prev = loc.history.runs.filter((x) => x.v && x.t < loc.latest.measuredAt).at(-1)?.r[target.id];
  return { state: prev && ['d', 's', 'n'].includes(prev[0]) ? 'down' : 'flaky', r };
}

// 같은 게이트웨이를 거치는 서비스 묶음의 대표 상태: 가장 많은 상태(동률이면 '응답함'이 아닌 쪽).
export function groupStates(members, loc) {
  const states = members.map((t) => ({ t, ...currentState(t, loc) }));
  const count = new Map();
  for (const x of states) count.set(x.state, (count.get(x.state) || 0) + 1);
  const major = [...count.entries()].sort((a, b) => b[1] - a[1] || (a[0] === 'up') - (b[0] === 'up'))[0][0];
  return { states, major };
}

// 상태별 개수. 묶음은 1개로 세고, 대표와 다른 서비스(폐기 등)는 따로 센다.
export function countStates(rows, group, loc) {
  const count = new Map();
  const add = (s) => count.set(s, (count.get(s) || 0) + 1);
  for (const t of rows) add(currentState(t, loc).state);
  if (group.length) {
    const { states, major } = groupStates(group, loc);
    add(major);
    for (const x of states) if (x.state !== major) add(x.state);
  }
  return count;
}

// 측정 중단 기준. GitHub 예약 실행은 30분 간격으로 걸어도 실제로는 몇 시간씩 밀리므로(2026-10-14~2027-01-01 297회 중앙값 약 6시간)
// 고정값 대신 최근 측정 간격 중앙값의 3배를 쓴다. 최소 90분.
export function staleThresholdMs(runs) {
  const t = (runs || []).slice(-21).map((r) => new Date(r.t).getTime()).filter(Number.isFinite).sort((a, b) => a - b);
  const gaps = t.slice(1).map((v, i) => v - t[i]).sort((a, b) => a - b);
  const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  return Math.max(90 * 60 * 1000, 3 * median);
}

// 다른 저장소에서 읽은 측정값의 형식 검사. 그 저장소에 쓰는 서버가 뚫려도 화면이 깨지거나 엉뚱한 내용이 나오지 않게 한다.
const STATUSES = new Set(['up', 'down', 'retired', 'changed', 'denied']);
const num = (v) => Number.isFinite(v) && v >= 0 && v <= 60_000;
const count = (v) => Number.isInteger(v) && v >= 0 && v <= 1_000_000;
const time = (v, now) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) && Date.parse(v) <= now + 24 * 3600 * 1000; // 보는 사람의 시계가 늦을 수 있어 하루까지 봐준다
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// 실패 이유는 lib.mjs가 만드는 문구만 받는다. 오류 코드까지 아는 것만 받아 아무 글이나 띄울 수 없게 한다.
const REASON = /^(서비스가 없거나 폐기됐다는 응답|샘플 데이터 정상|키 없음 응답 정상|시간 초과|(서버 오류|접근 거부|예상과 다른 응답) HTTP \d{3}|연결 실패 \((EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|EPROTO|UND_ERR_SOCKET|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_CERT_ALTNAME_INVALID|ERR_SSL)\))$/;
function cleanReason(v) {
  if (typeof v !== 'string') return '';
  if (v.startsWith('연결 실패 (ERR_SSL_')) return '연결 실패 (ERR_SSL)';
  return REASON.test(v) ? v : v.startsWith('연결 실패 (') ? '연결 실패' : '';
}

// 화면이 쓰는 값만 골라 새로 만든다.
export function cleanLatest(x, ids, now = Date.now()) {
  if (!obj(x) || !time(x.measuredAt, now) || typeof x.valid !== 'boolean' || !Array.isArray(x.results) || x.results.length > 100) return null;
  const results = [];
  for (const r of x.results) {
    if (!obj(r) || !STATUSES.has(r.status) || !num(r.ms)) return null;
    if (!ids.has(r.id)) continue;
    results.push({ id: r.id, status: r.status, ms: r.ms,
      reason: cleanReason(r.reason),
      schemaChangedAt: time(r.schemaChangedAt, now) ? r.schemaChangedAt : null });
  }
  return { measuredAt: x.measuredAt, valid: x.valid, results };
}

// 형식이 틀린 회차나 칸은 그것만 건너뛴다. 전체를 버리면 한 칸 때문에 7일 동안 안 보인다.
export function cleanHistory(x, ids, now = Date.now()) {
  if (!obj(x) || !Array.isArray(x.runs) || x.runs.length > 2000) return null;
  const runs = [];
  for (const run of x.runs) {
    if (!obj(run) || !time(run.t, now) || !obj(run.r)) continue;
    const r = {};
    for (const id of ids) {
      const v = Object.hasOwn(run.r, id) ? run.r[id] : undefined;
      if (v === undefined) continue;
      if (!Array.isArray(v) || typeof v[0] !== 'string' || !/^[udnsrcx]$/.test(v[0]) || !num(v[1])) continue;
      r[id] = [v[0], v[1]];
    }
    runs.push({ t: run.t, v: run.v ? 1 : 0, r });
  }
  return { runs };
}

export function cleanReach(x, ids, now = Date.now()) {
  if (!obj(x) || !time(x.since, now) || !count(x.runs) || !obj(x.targets)) return null;
  const targets = {};
  for (const id of ids) {
    const t = Object.hasOwn(x.targets, id) ? x.targets[id] : undefined;
    if (obj(t) && count(t.n) && count(t.u) && t.u <= t.n) targets[id] = { n: t.n, u: t.u, ...(t.s && count(t.s) ? { s: t.s } : {}) };
  }
  return { since: x.since, runs: x.runs, massRuns: 0, targets };
}
