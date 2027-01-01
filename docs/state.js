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

// 두 번 연속 실패해야 '응답 없음'. 무효 회차는 건너뛰고 바로 앞의 유효한 회차와 비교한다.
export function currentState(target, loc) {
  if (loc.stale) return { state: 'stale' };
  if (!loc.latest.valid) return { state: 'invalid' };
  const r = loc.latest.results.find((x) => x.id === target.id);
  if (!r) return { state: 'none' };
  // 막는 방식이 회차마다 다를 수 있어(시간 초과·502·302) 이유보다 '성공이 없었다'를 먼저 본다. 폐기 응답만은 그대로 보인다.
  if (r.status !== 'up' && r.status !== 'retired' && isNeverHere(loc, target)) return { state: 'never', r };
  if (r.status !== 'down') return { state: r.status, r };
  const prev = loc.history.runs.filter((x) => x.v && x.t < loc.latest.measuredAt).at(-1)?.r[target.id];
  return { state: prev && (prev[0] === 'd' || prev[0] === 's') ? 'down' : 'flaky', r };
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
