// 측정 결과 판정. 네트워크를 쓰지 않는 순수 함수만 둔다(테스트 대상).
import { createHash } from 'node:crypto';

export const STATUS = { UP: 'up', DOWN: 'down', RETIRED: 'retired', CHANGED: 'changed', DENIED: 'denied' };
export const HISTORY_DAYS = 7;

export function getPath(obj, path) {
  let cur = obj;
  for (const part of path.split('.')) {
    if (cur == null) return undefined;
    cur = Array.isArray(cur) && /^\d+$/.test(part) ? cur[Number(part)] : cur[part];
  }
  return cur;
}

function tryJson(body) {
  try { return JSON.parse(body); } catch { return undefined; }
}

function matches(rule, body, json, httpStatus, location) {
  if (rule.any) return rule.any.some((r) => matches(r, body, json, httpStatus, location));
  if (rule.status !== undefined) {
    if (httpStatus !== rule.status) return false;
    if (rule.locationIncludes !== undefined) return String(location || '').includes(rule.locationIncludes);
    return true;
  }
  if (rule.bodyIncludes !== undefined) return body.includes(rule.bodyIncludes);
  if (rule.jsonPath !== undefined) {
    const v = getPath(json, rule.jsonPath);
    if (rule.equals !== undefined) return v === rule.equals;
    if (rule.exists) return v !== undefined && v !== null;
  }
  return false;
}

// 응답 첫 행의 필드 이름으로 만든 지문. 값과 타입은 보지 않는다(값이 가끔 null인 API에서 오탐이 나므로).
export function fingerprint(rows) {
  const first = Array.isArray(rows) ? rows[0] : undefined;
  if (!first || typeof first !== 'object') return null;
  return createHash('sha256').update(Object.keys(first).sort().join(',')).digest('hex').slice(0, 12);
}

// httpStatus: 숫자, body: 문자열, location: 리다이렉트 Location 헤더(없으면 null).
// 네트워크 오류는 classifyError로 따로 판정한다.
export function classify(target, httpStatus, body, location = null) {
  const json = tryJson(body);
  if (target.retired && matches(target.retired, body, json, httpStatus, location)) {
    return { status: STATUS.RETIRED, reason: '서비스가 없거나 폐기됐다는 응답' };
  }
  if (matches(target.expect, body, json, httpStatus, location)) {
    const result = { status: STATUS.UP, reason: target.level === 'L4' ? '샘플 데이터 정상' : '키 없음 응답 정상' };
    if (target.rows) result.fingerprint = fingerprint(getPath(json, target.rows));
    return result;
  }
  if (httpStatus >= 500) return { status: STATUS.DOWN, reason: `서버 오류 HTTP ${httpStatus}` };
  // 방화벽·호출 제한 등. 'API 개편'으로 오해하지 않게 따로 둔다.
  if ([401, 403, 429].includes(httpStatus)) return { status: STATUS.DENIED, reason: `접근 거부 HTTP ${httpStatus}` };
  return { status: STATUS.CHANGED, reason: `예상과 다른 응답 HTTP ${httpStatus}` };
}

export function classifyError(err) {
  // AbortSignal.timeout 오류는 name이 TimeoutError이고 code는 숫자 23이다.
  const code = err?.name === 'TimeoutError' ? 'TimeoutError' : (err?.cause?.code || err?.code || err?.name || 'ERROR');
  const timeout = ['TimeoutError', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ABORT_ERR'].includes(code);
  // 오류 메시지에는 요청 URL이 들어갈 수 있으므로 코드만 남긴다.
  return { status: STATUS.DOWN, reason: timeout ? '시간 초과' : `연결 실패 (${String(code).slice(0, 40)})` };
}

// 주소(IP)를 찾지 못해 서버에 접속해 보지도 못한 실패. 이름 서버(DNS)가 늦게 답하면 연결 제한 10초에 먼저 걸려
// '시간 초과'로만 보이므로, 그때는 주소 조회를 한 번 더 해 보고(resolves) 나눈다. 기관 서버를 다시 부르지는 않는다.
const DNS_FAIL = /\((EAI_AGAIN|ENOTFOUND)\)$/;
export async function refineTimeout(result, resolves) {
  if (result.reason !== '시간 초과' || await resolves()) return result;
  return { ...result, reason: '연결 실패 (EAI_AGAIN)' };
}

// 'd' = 연결 실패·시간 초과(서버에 닿지 못함), 's' = 서버 오류 5xx(서버가 답함). 둘 다 화면에서는 '응답 없음'.
// 'n' = 주소 조회 실패(DNS). API 서버의 상태를 알 수 없으므로 장애와 나눈다.
const SHORT = { up: 'u', down: 'd', retired: 'r', changed: 'c', denied: 'x' };
const shortCode = (r) => (r.status !== 'down' ? SHORT[r.status] : r.http >= 500 ? 's' : DNS_FAIL.test(r.reason) ? 'n' : 'd');

// 이력은 측정 위치별로 7일치만 남긴다. 한 회차 = { t, v(유효 여부), r: { id: [상태 한 글자, ms] } }
export function appendHistory(history, latest, now = new Date(latest.measuredAt)) {
  const run = { t: latest.measuredAt, v: latest.valid ? 1 : 0, r: {} };
  for (const r of latest.results) run.r[r.id] = [shortCode(r), r.ms];
  const cutoff = now.getTime() - HISTORY_DAYS * 24 * 3600 * 1000;
  const runs = [...(history?.runs || []), run].filter((x) => new Date(x.t).getTime() >= cutoff);
  return { location: latest.location, runs };
}

// 지난 결과와 필드 지문이 다르면 변경 시각을 기록한다.
// 이번 회차에 지문이 없으면(실패 등) 지난 지문을 그대로 이어 받아, 복구 후에 바뀐 구조도 잡는다.
export function carrySchema(prev, results, measuredAt) {
  const prevById = new Map((prev?.results || []).map((r) => [r.id, r]));
  return results.map((r) => {
    const p = prevById.get(r.id);
    const changedAt = p?.schemaChangedAt ?? null;
    if (!r.fingerprint) return p?.fingerprint ? { ...r, fingerprint: p.fingerprint, fingerprintCarried: true, schemaChangedAt: changedAt } : { ...r, schemaChangedAt: changedAt };
    if (p?.fingerprint && p.fingerprint !== r.fingerprint) return { ...r, schemaChangedAt: measuredAt };
    return { ...r, schemaChangedAt: changedAt };
  });
}

// 측정 위치 목록: id 순으로 정렬해 회차마다 순서가 뒤집히지 않게 한다.
export function upsertLocation(locations, entry) {
  return [...(locations || []).filter((l) => l.id !== entry.id), entry].sort((a, b) => a.id.localeCompare(b.id));
}

// 해외 측정에서 서로 다른 주소(host) 여러 곳이 한꺼번에 연결되지 않으면(측정 회선 확인은 통과) 그 회차의 러너가
// 한국 쪽에서 막힌 것으로 추정한다. 대상 수가 아니라 주소 수로 센다. 공공데이터포털 게이트웨이 하나에 대상이 6개라,
// 대상 수로 세면 게이트웨이 하나만 멈춰도 무효가 되어 진짜 장애를 지운다(2026-12-29~30에 실제로 2회 그랬다).
// 근거(2026-10-14~2027-01-01, 297회): 연결되지 않은 주소 수가 1~4곳(272회)과 6~9곳(25회)으로 갈렸다.
// 늘 실패하는 브이월드·ITS도 이 수에 들어가므로, 실제로는 그 밖의 주소 3곳 이상이 함께 끊겨야 무효가 된다.
// 해외 측정만으로는 '국내 전체 장애'와 구분할 수 없으므로 장애로 단정하지 않고 그 회차를 무효로 뺀다.
export const MASS_FAILURE_HOSTS = 5;
export function massConnectFailure(results, targets, threshold = MASS_FAILURE_HOSTS) {
  const host = new Map(targets.map((t) => [t.id, new URL(t.url).host]));
  return new Set(results.filter((r) => r.status === 'down' && r.http == null).map((r) => host.get(r.id))).size >= threshold;
}

// 러너가 도는 클라우드. 리눅스가 알려 주는 기기 제조사 이름(sys_vendor)이 아는 값일 때만 정해 둔 이름으로 바꾼다.
// 2027-01-02에 러너 16대로 확인: 로그에 적힌 클라우드(Azure 15, AWS 1)와 모두 같았다.
const CLOUDS = new Map([['Microsoft Corporation', 'azure'], ['Amazon EC2', 'aws']]);
export const cloudFromVendor = (vendor) => CLOUDS.get(String(vendor).trim()) ?? null;

// 전체 기간 누적. 이력은 7일치만 남으므로, 대상별 정상 응답 횟수를 따로 쌓는다.
// 한꺼번에 막힌 회차는 횟수(massRuns)만 세고 대상별 집계에서 뺀다. 측정하는 쪽 회선이 끊긴 회차는 세지 않는다.
// cloud: 러너가 돈 클라우드. 막힌 회차가 2026-12부터 AWS 러너에 몰려(18회 중 16회. Azure는 2027-01-02에 처음 1회) 나눠 센다.
// region: 러너가 인터넷으로 나간 지점(나라-공항 코드). Azure와 AWS가 같은 지점으로 나가기도 해서 클라우드 이름을 앞에 붙인다.
export function addReach(reach, latest) {
  const out = structuredClone(reach ?? { since: latest.measuredAt, runs: 0, massRuns: 0, targets: {}, clouds: {}, regions: {} });
  const mass = latest.invalidReason === 'mass-connect-failure';
  if (!latest.valid && !mass) return out;
  out.until = latest.measuredAt;
  out.runs += 1;
  if (mass) out.massRuns += 1;
  const tally = (group, key) => {
    const g = ((out[group] ||= {})[key] ||= { runs: 0, massRuns: 0 });
    g.runs += 1;
    if (mass) g.massRuns += 1;
  };
  if (latest.cloud) tally('clouds', latest.cloud);
  if (latest.region) tally('regions', [latest.cloud, latest.region].filter(Boolean).join(' '));
  if (!mass) {
    for (const r of latest.results) {
      const t = (out.targets[r.id] ||= { n: 0, u: 0 });
      t.n += 1;
      if (r.status === 'up') t.u += 1;
      if (r.http >= 500) t.s = (t.s || 0) + 1; // 서버가 5xx로라도 답한 횟수. 막힌 것인지 가를 때 쓴다
    }
  }
  return out;
}
