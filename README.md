# Paseo Archive Cleaner

> Select, back up, restore, and permanently delete archived Paseo agents and workspaces directly from the sidebar — 100% local, zero external network calls, and English/Korean UI support.

Paseo의 보관함(Archived)에 쌓인 에이전트와 워크스페이스를 사이드바 팝오버 또는 전체 화면에서 체크박스로 선택해 안전하게 정리할 수 있는 로컬 플러그인입니다.

![Archive Cleaner screenshot](./assets/screenshot-en.png)

## 주요 기능 / Features

- **사이드바 빠른 접근**: 사이드바 하단 `Archive Cleaner (보관함 정리)` 행에서 보관 항목 개수를 확인하고 클릭 한 번으로 체크박스 팝오버 열기 (전체 화면 및 `Ctrl+K` Command Center 지원)
- **필터 및 용량 표시**: 전체 / 에이전트 / 워크스페이스 탭, 제목·경로 검색, 항목별 및 선택 항목 예상 용량 표시
- **활성(Active) 항목 자동 보호**: 조회 및 삭제 직전에 `archivedAt` 상태를 서버에서 재검증하여 실행 중이거나 활성 상태인 에이전트·워크스페이스를 원천 보호
- **2중 안전장치 (확인 창 + 백업 후 삭제 + 복원)**:
  - 삭제 전 확인 단계(팝오버 인라인 확인 / 전체 화면 모달) 필수 통과
  - **백업 후 삭제** 선택 시 타임스탬프 폴더에 메타데이터와 최근 타임라인을 먼저 저장하며, 백업 실패 시 삭제를 즉시 중단
  - 전체 화면의 **최근 백업 기록**에서 경로 복사 및 기존 항목을 덮어쓰지 않는 안전한 복원 지원
- **다국어 지원**: 영문(`en`) 기본 + 한국어(`ko`) 자동 전환 (Paseo 언어 설정 연동)
- **외부 통신 없음**: 100% 로컬 동작, 텔레메트리 및 외부 전송 없음, LLM 토큰 소모 없음

## 건드리는 로컬 파일 / 경로

경로는 하드코딩하지 않고 `PASEO_HOME` 환경 변수 또는 `path.join(os.homedir(), ".paseo")`를 기준으로 Windows·macOS·Linux에서 동일하게 동작합니다.

- **읽기 대상**
  - `<PASEO_HOME>/agents/*/*.json` (보관된 에이전트 메타데이터)
  - `<PASEO_HOME>/projects/workspaces.v2.json` (보관된 워크스페이스 레코드)
  - 호스트 데몬 타임라인 API (백업 생성 시 최근 타임라인 저장용)
- **삭제 대상 (사용자가 확인 창에서 승인한 `archived` 항목만)**
  - 보관된 에이전트: 공식 CLI `paseo agent delete <id>` 실행 (데몬 DB 및 에이전트 JSON 영구 삭제)
  - 보관된 워크스페이스: `<PASEO_HOME>/projects/workspaces.v2.json`에서 원자적(atomic)으로 레코드 제거
  - *(선택 옵션)* 확인 창에서 체크한 경우에만 Paseo가 생성한 `<PASEO_HOME>/workspaces/<workspaceId>` 폴더 삭제 (사용자 프로젝트 저장소는 절대 삭제하지 않음)
- **백업 저장 위치**
  - 기본값: `<PASEO_HOME>/plugin-data/archive-cleaner/backups/backup-YYYYMMDD-HHmmss/`
  - **Settings → Plugins → Archive Cleaner**에서 원하는 로컬 폴더로 변경 가능

## 요구 사항 / Requirements

- Paseo `>= 0.22.4`
- 지원 OS: Windows / macOS / Linux
- 데몬 호스트에서 `paseo` CLI 실행 가능 환경

## 설치 방법 / Installation

공식 마켓플레이스 등록 후에는 Paseo 앱의 **Settings → Plugins**에서 설치하거나 아래 CLI로 설치할 수 있습니다.

```bash
# GitHub 공개 저장소에서 직접 설치 (태그 고정 권장)
paseo plugin add git:10billon/paseo-archive-cleaner --ref v1.0.0

# 로컬 개발 폴더에서 설치
paseo plugin install /absolute/path/to/archive-cleaner
```

## 개발 및 검증

```bash
npm install
npm run typecheck
paseo plugin reload archive-cleaner
```

## 보안 및 권한 안내 / Security & Permissions

- Paseo 플러그인 특성상 서버 코드는 데몬 호스트의 사용자 권한으로 로컬 파일 및 `paseo` CLI에 접근합니다.
- 모든 플러그인 RPC는 기본 소유자 권한(`daemon.manage`)으로 보호됩니다.
- 어떠한 외부 서버로도 데이터를 전송하지 않으며, 삭제 직전 서버에서 `archivedAt` 여부를 다시 검증합니다.
- **Paseo 0.22.4 참고**: 0.22.4에는 워크스페이스 영구 삭제 RPC가 없어 `workspaces.v2.json`을 직접 갱신합니다. Paseo 기본 보관함 화면에 변경 사항을 완전히 반영하려면 Paseo를 한 번 재시작하세요.

## 라이선스 / License

MIT — [LICENSE](./LICENSE)
