import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  classify, classifyError, appendHistory, carrySchema, fingerprint, getPath, upsertLocation,
} from './lib.mjs';

const config = JSON.parse(readFileSync(new URL('./targets.json', import.meta.url), 'utf8'));
const T = Object.fromEntries(config.targets.map((t) => [t.id, t]));

// 실측 응답 본문(2026-10-10~11, 한국 회선)
const GW_NOKEY = '<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE_KEY_IS_NULL</errMsg><returnReasonCode>20</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>';
const GW_RETIRED = '<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>NO_OPENAPI_SERVICE_ERROR</errMsg><returnReasonCode>12</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>';
const NEIS_OK = JSON.stringify({ schoolInfo: [{ head: [{ list_total_count: 1 }, { RESULT: { CODE: 'INFO-000' } }] }, { row: [{ SCHUL_NM: 'x', SD_SCHUL_CODE: '1' }] }] });
const NEIS_ERR = JSON.stringify({ RESULT: { CODE: 'ERROR-290', MESSAGE: '인증키가 유효하지 않습니다.' } });

test('모든 대상에 필수 필드가 있고 id가 겹치지 않는다', () => {
  const ids = new Set();
  for (const t of config.targets) {
    assert.ok(t.id && t.name && t.org && t.url && t.expect && t.level, t.id);
    assert.ok(!ids.has(t.id), `중복 id ${t.id}`);
    ids.add(t.id);
    assert.ok(!/servicekey=[^&]+|crtfc_key=[^&]+|[?&]key=[^&]+/i.test(t.url), `키가 URL에 들어 있음: ${t.id}`);
  }
  assert.ok(!/\.(go|or)\.kr/.test(config.networkCheck.url), '회선 확인은 한국 공공기관과 무관한 곳이어야 함');
});

test('게이트웨이: 키 없음 응답은 up, 폐기 응답은 retired, 5xx는 down, 그 밖은 changed', () => {
  assert.equal(classify(T['holiday'], 401, GW_NOKEY).status, 'up');
  assert.equal(classify(T['holiday'], 400, GW_RETIRED).status, 'retired');
  assert.equal(classify(T['holiday'], 502, '<html>Bad Gateway</html>').status, 'down');
  assert.equal(classify(T['holiday'], 200, '<html>점검 중</html>').status, 'changed');
});

test('샘플 데이터 대상은 필드 지문을 남긴다', () => {
  const r = classify(T['neis-school'], 200, NEIS_OK);
  assert.equal(r.status, 'up');
  assert.match(r.fingerprint, /^[0-9a-f]{12}$/);
  assert.equal(classify(T['neis-school'], 200, NEIS_ERR).status, 'changed');
});

test('DART는 302 + /error.html 또는 status 100이면 응답함', () => {
  assert.equal(classify(T['dart'], 302, '', '/error.html').status, 'up');
  assert.equal(classify(T['dart'], 302, '', '/maintenance.html').status, 'changed');
  assert.equal(classify(T['dart'], 200, '{}').status, 'changed');
  assert.equal(classify(T['dart'], 200, '{"status":"100","message":"인증키가 누락되었습니다."}').status, 'up');
});

test('KOSIS의 비표준 JSON 응답도 판정한다', () => {
  assert.equal(classify(T['kosis'], 200, '{err:"10",errMsg:"인증KEY값이 누락되었습니다."}').status, 'up');
});

test('네트워크 오류는 down이고 URL을 남기지 않는다', () => {
  const timeout = classifyError(Object.assign(new Error('x'), { name: 'TimeoutError', code: 23 }));
  assert.deepEqual(timeout, { status: 'down', reason: '시간 초과' });
  const refused = classifyError(Object.assign(new TypeError('fetch failed https://a?serviceKey=SECRET'), { cause: { code: 'ECONNREFUSED' } }));
  assert.equal(refused.reason, '연결 실패 (ECONNREFUSED)');
  assert.ok(!JSON.stringify(refused).includes('SECRET'));
});

test('401·403·429 불일치는 접근 거부로 따로 본다', () => {
  assert.equal(classify(T['kosis'], 403, '<html>Access Denied</html>').status, 'denied');
  assert.equal(classify(T['kosis'], 429, 'Too Many').status, 'denied');
  assert.equal(classify(T['holiday'], 401, GW_NOKEY).status, 'up');
});

test('좁힌 서명: 본문 어딘가에 숫자만 있어서는 응답함이 아니다', () => {
  assert.equal(classify(T['its'], 403, '<html>request id 4005</html>').status, 'denied');
  assert.equal(classify(T['its'], 401, '{"header":{"resultCode":4005}}').status, 'up');
});

test('측정 위치 목록은 id 순으로 고정된다', () => {
  const a = upsertLocation([{ id: 'oracle-kr' }], { id: 'github-actions' });
  const b = upsertLocation(a, { id: 'oracle-kr', label: 'x' });
  assert.deepEqual(a.map((l) => l.id), ['github-actions', 'oracle-kr']);
  assert.deepEqual(b.map((l) => l.id), ['github-actions', 'oracle-kr']);
});

test('이력은 7일치만 남긴다', () => {
  const old = { runs: [{ t: '2026-10-01T00:00:00Z', v: 1, r: {} }, { t: '2026-10-09T00:00:00Z', v: 1, r: {} }] };
  const latest = { location: 'x', measuredAt: '2026-10-11T00:00:00Z', valid: true, results: [{ id: 'a', status: 'up', ms: 10 }] };
  const h = appendHistory(old, latest);
  assert.deepEqual(h.runs.map((r) => r.t), ['2026-10-09T00:00:00Z', '2026-10-11T00:00:00Z']);
  assert.deepEqual(h.runs[1].r.a, ['u', 10]);
  const h2 = appendHistory(null, { location: 'x', measuredAt: '2026-10-11T00:00:00Z', valid: true, results: [
    { id: 'a', status: 'down', http: 502, ms: 5 }, { id: 'b', status: 'down', http: null, ms: 15000 }] });
  assert.deepEqual([h2.runs[0].r.a[0], h2.runs[0].r.b[0]], ['s', 'd']); // 5xx는 서버가 답한 것
});

test('필드 지문이 바뀌면 변경 시각을 남기고, 다음 회차에도 유지한다', () => {
  const prev = { results: [{ id: 'a', fingerprint: 'aaa', schemaChangedAt: null }] };
  const now = carrySchema(prev, [{ id: 'a', fingerprint: 'bbb' }], 'T1');
  assert.equal(now[0].schemaChangedAt, 'T1');
  const later = carrySchema({ results: now }, [{ id: 'a', fingerprint: 'bbb' }], 'T2');
  assert.equal(later[0].schemaChangedAt, 'T1');
  // 실패 회차를 지나도 지난 지문을 이어 받아, 복구 후 바뀐 구조를 잡는다
  const failed = carrySchema({ results: later }, [{ id: 'a', status: 'down' }], 'T3');
  assert.equal(failed[0].fingerprint, 'bbb');
  const back = carrySchema({ results: failed }, [{ id: 'a', fingerprint: 'ccc' }], 'T4');
  assert.equal(back[0].schemaChangedAt, 'T4');
});

test('fingerprint는 값이 아니라 필드 구조만 본다', () => {
  assert.equal(fingerprint([{ a: 1, b: 'x' }]), fingerprint([{ b: 'y', a: 2 }]));
  assert.equal(fingerprint([{ a: null }]), fingerprint([{ a: 1.5 }]));
  assert.notEqual(fingerprint([{ a: 1 }]), fingerprint([{ a: 1, b: 2 }]));
  assert.equal(fingerprint([]), null);
  assert.equal(getPath({ a: [{ b: 3 }] }, 'a.0.b'), 3);
});

test('해외 측정: 7일 내내 성공이 없는 곳만 7일간 성공 없음', async () => {
  const { currentState, neverSucceeded } = await import('./docs/state.js');
  const hist = (id, codes) => codes.map((c, i) => ({ t: `T${100 + i}`, v: 1, r: { [id]: [c, 1] } }));
  const loc = (id, codes, scope = 'overseas', status = 'down') => ({
    scope, stale: false, history: { runs: hist(id, codes) },
    latest: { valid: true, measuredAt: `T${99 + codes.length}`, results: [{ id, status, reason: '시간 초과' }] },
  });
  const state = (...a) => currentState(T[a[0]], loc(...a)).state;
  assert.equal(state('its', Array(8).fill('d')), 'never');
  assert.equal(state('vworld', ['s', 'd', 's', 'd', 'c', 's', 's', 'd']), 'never'); // 502와 시간 초과가 섞여도 같다
  assert.equal(state('holiday', ['u', 'u', 'u', 'u', 'u', 'u', 'd', 'd']), 'down'); // 평소 닿던 곳의 장애는 가리지 않는다
  assert.equal(state('holiday', ['u', ...Array(30).fill('d')]), 'down'); // 7일 안에 한 번이라도 성공했으면 긴 장애도 그대로
  assert.equal(state('its', Array(8).fill('d'), 'domestic'), 'down'); // 국내 측정에서는 장애다
  assert.equal(state('vworld', Array(8).fill('d'), 'overseas', 'changed'), 'never'); // 이번만 302였어도 같다
  assert.equal(state('holiday', Array(8).fill('r'), 'overseas', 'retired'), 'retired'); // 폐기 응답은 그대로 보인다
  assert.equal(neverSucceeded('its', hist('its', ['d', 'd', 'd', 'd', 'd'])), false); // 5회 이하면 판단하지 않는다
});

test('연속 실패는 무효 회차를 건너뛰고 센다', async () => {
  const { currentState } = await import('./docs/state.js');
  const loc = (codes, at) => ({
    scope: 'overseas', stale: false, latest: { valid: true, measuredAt: `T${at ?? 9 + codes.length}`, results: [{ id: 'dart', status: 'down', reason: '시간 초과' }] },
    history: { runs: codes.map(([v, c], i) => ({ t: `T${10 + i}`, v, r: { dart: [c, 1] } })) },
  });
  assert.equal(currentState(T.dart, loc([[1, 'u'], [0, 'd'], [1, 'd']])).state, 'flaky'); // 앞 회차의 실패는 무효였다
  assert.equal(currentState(T.dart, loc([[1, 'd'], [0, 'd'], [1, 'd']])).state, 'down');
  assert.equal(currentState(T.dart, loc([[1, 'd']])).state, 'flaky'); // 비교할 앞 회차가 없다
  // 마지막 회차가 무효라 그 앞의 유효한 측정(T11)을 보여 줄 때도, 그보다 앞선 회차와 비교한다
  assert.equal(currentState(T.dart, loc([[1, 'u'], [1, 'd'], [0, 'd']], 11)).state, 'flaky');
  assert.equal(currentState(T.dart, loc([[1, 'd'], [1, 'd'], [0, 'd']], 11)).state, 'down');
});

test('게이트웨이 묶음: 서비스 하나만 폐기돼도 대표 상태는 그대로, 요약에는 따로 나온다', async () => {
  const { groupStates, countStates } = await import('./docs/state.js');
  const gw = config.targets.filter((t) => t.url.includes('apis.data.go.kr'));
  assert.equal(gw.length, 6);
  for (const odd of [0, 3]) { // 첫 서비스, 중간 서비스
    const loc = { scope: 'overseas', stale: false, history: { runs: [] },
      latest: { valid: true, results: gw.map((t, i) => ({ id: t.id, status: i === odd ? 'retired' : 'up' })) } };
    assert.equal(groupStates(gw, loc).major, 'up');
    assert.deepEqual([...countStates([], gw, loc)].sort(), [['retired', 1], ['up', 1]]);
  }
});

test('누적: 막힌 회차는 횟수만 세고, 회선이 끊긴 회차는 세지 않는다', async () => {
  const { addReach } = await import('./lib.mjs');
  const run = (t, status, extra = {}) => ({ measuredAt: t, valid: true, results: [{ id: 'a', status }], ...extra });
  let r = addReach(null, run('T1', 'up', { cloud: 'azure', region: 'US-IAD' }));
  r = addReach(r, run('T2', 'down'));
  r = addReach(r, run('T3', 'down', { valid: false, invalidReason: 'mass-connect-failure', cloud: 'aws', region: 'US-IAD' }));
  const before = r;
  r = addReach(r, run('T4', 'down', { valid: false }));
  assert.deepEqual(r, { since: 'T1', until: 'T3', runs: 3, massRuns: 1, targets: { a: { n: 2, u: 1 } }, clouds: { azure: { runs: 1, massRuns: 0 }, aws: { runs: 1, massRuns: 1 } }, regions: { 'azure US-IAD': { runs: 1, massRuns: 0 }, 'aws US-IAD': { runs: 1, massRuns: 1 } } });
  assert.deepEqual(before, r); // 원본을 바꾸지 않는다
});

test('측정 중단 기준은 실제 측정 간격에 맞춘다', async () => {
  const { staleThresholdMs } = await import('./docs/state.js');
  const runs = (minutes) => minutes.map((m) => ({ t: new Date(Date.UTC(2026, 9, 18) + m * 60000).toISOString() }));
  assert.equal(staleThresholdMs(runs([0, 30, 60, 90])), 90 * 60000);
  assert.equal(staleThresholdMs(runs([0, 200, 410, 620])), 3 * 210 * 60000);
  assert.equal(staleThresholdMs([]), 90 * 60000);
});

test('해외 측정: 서로 다른 주소 5곳 이상이 연결되지 않아야 무효다(게이트웨이 하나의 장애는 지우지 않는다)', async () => {
  const { massConnectFailure } = await import('./lib.mjs');
  const fail = (ids, http = null) => config.targets.map((t) => (ids.includes(t.id) ? { id: t.id, status: 'down', http } : { id: t.id, status: 'up', http: 200 }));
  const gw = config.targets.filter((t) => t.url.includes('apis.data.go.kr')).map((t) => t.id);
  const mass = (ids, http) => massConnectFailure(fail(ids, http), config.targets);
  assert.equal(mass([...gw, 'its']), false); // 2026-12-29 23:24Z 실제 기록
  assert.equal(mass([...gw, 'its', 'vworld']), false); // 2026-12-30 03:41Z 실제 기록
  assert.equal(mass([...gw, 'its', 'vworld', 'law-drf']), false); // 주소 4곳
  assert.equal(mass([...gw, 'its', 'law-drf', 'kosis', 'juso']), true); // 주소 5곳
  assert.equal(mass(config.targets.map((t) => t.id), 502), false); // 5xx는 서버가 답한 것
});

test('누적 파일에 지역 칸이 없어도 멈추지 않는다', async () => {
  const { addReach } = await import('./lib.mjs');
  const old = { since: 'T0', runs: 1, massRuns: 0, targets: {} };
  assert.deepEqual(addReach(old, { measuredAt: 'T1', valid: true, region: 'US-IAD', results: [] }).regions, { 'US-IAD': { runs: 1, massRuns: 0 } });
  assert.deepEqual(addReach(old, { measuredAt: 'T1', valid: true, cloud: 'aws', results: [] }).clouds, { aws: { runs: 1, massRuns: 0 } });
});

test('다른 저장소의 측정값은 형식이 맞을 때만, 아는 값만 쓴다', async () => {
  const { cleanLatest, cleanHistory, cleanReach } = await import('./docs/state.js');
  const ids = new Set(['a']); const now = Date.parse('2027-01-02T04:00:00Z'); const t = '2027-01-02T03:59:00.000Z';
  const row = (o) => ({ id: 'a', status: 'down', ms: 5, reason: '연결 실패 (EAI_AGAIN)', ...o });
  const latest = (o) => cleanLatest({ measuredAt: t, valid: true, label: '가짜', results: [row({})], ...o }, ids, now);
  assert.deepEqual(latest({}), { measuredAt: t, valid: true, results: [{ id: 'a', status: 'down', ms: 5, reason: '연결 실패 (EAI_AGAIN)', schemaChangedAt: null }] });
  assert.equal(latest({ results: [row({ reason: '여기로 오세요 https://x.test' })] }).results[0].reason, '');
  assert.equal(latest({ results: [row({ reason: '긴급점검 카카오톡으로 문의하세요' })] }).results[0].reason, '');
  assert.equal(latest({ results: [row({ reason: '연결 실패 (call_me_now)' })] }).results[0].reason, '연결 실패');
  // lib.mjs가 만드는 이유는 그대로 통과한다
  const { classify, classifyError } = await import('./lib.mjs');
  const made = [[200, 'ok'], [503, ''], [403, ''], [302, '']].map(([h, b]) => classify({ level: 'L2', expect: { bodyIncludes: 'ok' } }, h, b).reason);
  for (const reason of [...made, classifyError({ name: 'TimeoutError' }).reason, classifyError({ cause: { code: 'ECONNRESET' } }).reason]) assert.equal(latest({ results: [row({ reason })] }).results[0].reason, reason);
  assert.deepEqual(latest({ results: [row({ id: '__proto__' })] }).results, []);
  for (const bad of [{ measuredAt: '2099-01-01T00:00:00Z' }, { measuredAt: 1 }, { valid: 1 }, { results: {} }, { results: [null] }, { results: [row({ status: 'x y' })] }, { results: [row({ ms: 'x' })] }, { results: [row({ ms: 1e308 })] }]) assert.equal(latest(bad), null, JSON.stringify(bad));
  assert.equal(cleanLatest(null, ids, now), null);
  assert.deepEqual(cleanHistory({ runs: [{ t, v: 1, r: { a: ['u', 3], b: ['<', 0] } }] }, ids, now), { runs: [{ t, v: 1, r: { a: ['u', 3] } }] });
  for (const bad of [null, {}, { runs: 'x' }]) assert.equal(cleanHistory(bad, ids, now), null);
  // 틀린 회차나 칸은 그것만 건너뛴다
  const good = { t, v: 1, r: { a: ['n', 3] } };
  assert.deepEqual(cleanHistory({ runs: [null, { t: 'x', v: 1, r: {} }, good] }, ids, now).runs, [good]);
  for (const v of [['uu', 3], [['u'], 3], ['d', 60_001]]) assert.deepEqual(cleanHistory({ runs: [{ t, v: 1, r: { a: v } }, good] }, ids, now).runs, [{ t, v: 1, r: {} }, good]);
  assert.equal(latest({ results: [row({ reason: '연결 실패 (ERR_SSL_KAKAO_GOV24HELP_01012345678)' })] }).results[0].reason, '연결 실패 (ERR_SSL)');
  assert.deepEqual(cleanReach({ since: t, runs: 2, massRuns: 9, targets: { a: { n: 2, u: 1 } } }, ids, now), { since: t, runs: 2, massRuns: 0, targets: { a: { n: 2, u: 1 } } });
  assert.deepEqual(cleanReach({ since: t, runs: 2, targets: { a: { n: 1, u: 2 } } }, ids, now).targets, {});
  for (const runs of ['2', 1e308, 1.5]) assert.equal(cleanReach({ since: t, runs, targets: {} }, ids, now), null);
});

test('국내 측정: 그 서버에서만 막히는 것을 확인한 대상만 장애와 나눠 보인다', async () => {
  const { currentState } = await import('./docs/state.js');
  const runs = (c) => ['T1', 'T2'].map((t) => ({ t, v: 1, r: { its: [c, 1], neis: ['d', 1] } }));
  const loc = (c) => ({ scope: 'domestic', blocked: ['its'], history: { runs: runs(c) }, latest: { valid: true, measuredAt: 'T2', results: [{ id: 'its', status: 'down' }, { id: 'neis', status: 'down' }] } });
  assert.equal(currentState({ id: 'its' }, loc('d')).state, 'blocked');
  assert.equal(currentState({ id: 'its' }, loc('u')).state, 'flaky'); // 한 번이라도 닿았으면 장애로 본다
  assert.equal(currentState({ id: 'its' }, loc('s')).state, 'down'); // 5xx는 서버가 답한 것
  assert.equal(currentState({ id: 'its' }, { ...loc('d'), reach: { targets: { its: { n: 500, u: 1 } } } }).state, 'down');
  assert.equal(currentState({ id: 'neis' }, loc('d')).state, 'down');
});

test('러너 클라우드는 아는 제조사 이름일 때만 적는다', async () => {
  const { cloudFromVendor } = await import('./lib.mjs');
  assert.equal(cloudFromVendor('Microsoft Corporation\n'), 'azure');
  assert.equal(cloudFromVendor('Amazon EC2\n'), 'aws');
  for (const v of ['', 'QEMU', 'constructor', '__proto__', '10.0.0.1', undefined, null]) assert.equal(cloudFromVendor(v), null, String(v));
});

test('주소 조회 실패는 장애와 나눈다', async () => {
  const { refineTimeout, addReach } = await import('./lib.mjs');
  const { currentState } = await import('./docs/state.js');
  const slow = { status: 'down', reason: '시간 초과' };
  assert.deepEqual(await refineTimeout(slow, async () => true), slow); // 주소는 나오는데 서버가 답하지 않음
  const dns = await refineTimeout(slow, async () => false);
  assert.equal(dns.reason, '연결 실패 (EAI_AGAIN)');
  await refineTimeout({ status: 'down', reason: '연결 실패 (ECONNRESET)' }, () => assert.fail('시간 초과가 아니면 조회하지 않는다'));
  const h = appendHistory(null, { location: 'x', measuredAt: '2027-01-02T00:00:00.000Z', valid: true, results: [{ id: 'a', http: null, ms: 1, ...dns }, { id: 'b', http: null, ms: 1, ...slow }, { id: 'c', http: 502, ms: 1, status: 'down', reason: '서버 오류 HTTP 502' }] });
  assert.deepEqual(Object.values(h.runs[0].r).map((v) => v[0]), ['n', 'd', 's']);
  const loc = (r, prev) => ({ scope: 'domestic', blocked: ['its'], history: { runs: [{ t: 'T1', v: 1, r: { a: [prev, 1], its: ['d', 1] } }] }, latest: { valid: true, measuredAt: 'T2', results: [{ id: 'a', ...r }, { id: 'its', ...r }] } });
  assert.equal(currentState({ id: 'a' }, loc(dns, 'd')).state, 'dns');
  assert.equal(currentState({ id: 'a' }, loc(slow, 'n')).state, 'down');
  assert.equal(currentState({ id: 'its' }, loc(dns, 'd')).state, 'blocked');
  // 막힘으로 보던 곳이 5xx로라도 답한 적이 있으면 이력이 지워진 뒤에도 기억한다
  const reach = addReach(null, { measuredAt: 'T1', valid: true, results: [{ id: 'its', status: 'down', http: 502 }] });
  assert.equal(reach.targets.its.s, 1);
  assert.equal(currentState({ id: 'its' }, { ...loc(slow, 'd'), reach }).state, 'down');
});
