#!/usr/bin/env bash
# 마지막 테스트 이후 앱(*.html)을 바꾼 커밋이 쌓이면 tester 에이전트를 돌리라고 알린다.
# UserPromptSubmit hook에서 매 요청마다 실행된다. 조용히 끝나는 것이 기본이다.
#
# - 마지막 테스트 커밋: .claude/tester-last-commit (tester 에이전트가 모두 통과했을 때 기록, git에 올리지 않음)
# - 기준 개수: 환경변수 CT_TEST_THRESHOLD (기본 3)

cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" 2>/dev/null || exit 0
cat >/dev/null 2>&1 # hook 입력(stdin)은 쓰지 않는다

THRESHOLD="${CT_TEST_THRESHOLD:-3}"
MARK=".claude/tester-last-commit"

git rev-parse --git-dir >/dev/null 2>&1 || exit 0
HEAD=$(git rev-parse HEAD 2>/dev/null) || exit 0

# 기록이 없거나 기록된 커밋이 사라졌으면(리베이스 등) 지금을 기준으로 삼고 끝낸다
if [ ! -s "$MARK" ] || ! git cat-file -e "$(cat "$MARK")^{commit}" 2>/dev/null; then
  echo "$HEAD" > "$MARK"
  exit 0
fi

LAST=$(cat "$MARK")
COUNT=$(git rev-list --count "$LAST..HEAD" -- '*.html' 2>/dev/null || echo 0)

if [ "$COUNT" -ge "$THRESHOLD" ]; then
  MSG="마지막 테스트($(git rev-parse --short "$LAST")) 이후 앱 파일을 바꾼 커밋이 ${COUNT}개 쌓였습니다."
  printf '{"systemMessage":"🧪 %s tester 에이전트로 회귀 테스트를 돌립니다.","hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"%s 사용자가 이 상황에서 테스트를 자동으로 돌리도록 미리 요청했다. 이번 요청을 처리한 뒤(요청이 앱 수정이면 수정과 커밋을 마친 뒤) tester 에이전트(subagent_type: tester)를 실행하고 결과를 사용자에게 짧게 알려라. 실패가 있으면 BACKLOG.md에 항목으로 남긴다."}}\n' "$MSG" "$MSG"
fi
exit 0
