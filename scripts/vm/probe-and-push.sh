#!/usr/bin/env bash
# 국내 서버에서 systemd 타이머가 30분마다 돌린다. 측정값만 담는 저장소(kr-public-api-status-data)에 올린다.
# 코드는 /opt/kr-status에 관리자가 직접 복사해 둔 것만 쓴다. GitHub에서 자동으로 받지 않는다.
# 커밋은 하루에 하나로 합친다. 30분마다 쌓으면 저장소가 금방 커진다. 7일 이력이 날마다 남아 전체 기록은 되살릴 수 있다.
set -euo pipefail
cd "$HOME/data"
git fetch --quiet origin main
git reset --hard --quiet origin/main

node /opt/kr-status/probe.mjs --location oracle-kr --scope domestic --label "국내 클라우드 (Oracle 춘천)" --out "$HOME/data"
git add oracle-kr
if git diff --cached --quiet; then exit 0; fi
day="data: oracle-kr $(date -u +%Y-%m-%d)"
amend=()
if [ "$(git log -1 --format=%s)" = "$day" ]; then amend=(--amend); fi
git -c user.name="status-bot" -c user.email="status-bot@invalid" commit --quiet "${amend[@]}" -m "$day"
# 재시도는 잠깐의 통신 오류용이다. 그사이 원격이 바뀌었으면 덮어쓰지 않고 이 회차를 버린다. 다음 회차에 맞춰진다.
for i in 1 2 3; do
  if git push --quiet --force-with-lease origin HEAD:main; then exit 0; fi
  sleep 5
done
exit 1
