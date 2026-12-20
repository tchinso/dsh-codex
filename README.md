# dsh-codex

한국어 | [English](README.en.md)

DeepSeek Harness(DSH)에서 Codex CLI에 계획과 대부분의 기술적 판단을 위임하는 플러그인입니다. DSH가 Codex의 지시에 따라 코드를 작성하고 검증합니다.

## 목차

- [요구 사항](#요구-사항)
- [설치](#설치)
- [모델 설정](#모델-설정)
- [업데이트와 삭제](#업데이트와-삭제)
- [로컬 빌드](#로컬-빌드)
- [사용법](#사용법)
- [설정](#설정)
- [격리와 작업 상태](#격리와-작업-상태)
- [문제 해결](#문제-해결)
- [호환성 제한](#호환성-제한)

## 요구 사항

- Windows 11, Node.js 24.9 이상, pnpm(또는 DSH가 제공하는 패키지 관리자) 및 DSH. 주요 호환 대상은 DSH 0.2.2-rc.5입니다.
- Codex 로그인. 기존 인증을 사용하므로 별도의 OpenAI API 키는 필요하지 않습니다.
- tools, skills, agents, working-directory 서비스가 활성화된 DSH 프로필.

계획은 공식 Codex CLI를 호출합니다. 플러그인은 첫 사용을 포함해 CLI 실행 파일을 찾지 못하는 오류가 발생한 경우에만 기존 npm 설치를 확인하고, 없으면 npm 또는 pnpm으로 공식 `@openai/codex`를 사용자 전용 디렉터리에 설치한 뒤 한 번 재시도합니다. 자동 설치에는 네트워크 연결이 필요합니다. 인증이나 샌드박스 오류를 이유로 다시 설치하지 않으며, 설치 확인을 위한 모델 호출도 하지 않습니다.

기존 Codex 인증이 없다면 로그인해야 합니다. `codex`가 PATH에 있다면 `codex login`을 실행하세요. 플러그인이 사용자 전용 디렉터리에 CLI를 설치한 경우에는 PowerShell에서 다음 명령으로 로그인할 수 있습니다.

```powershell
node "$env:LOCALAPPDATA\dsh-codex\codex-cli\node_modules\@openai\codex\bin\codex.js" login
```

Codex는 이 플러그인이 사용하는 CLI 옵션을 지원해야 합니다. 실행 시 사용자 수준 Codex 설정을 제외하므로 사용자 설정의 MCP 서버는 그대로 둘 수 있습니다. Windows에서는 선택된 `windows.sandbox` 설정을 확인해 실행에도 전달합니다. 프로젝트 설정 계층, 사용자 외 설정에 정의된 MCP 서버, 기본값이 아닌 모델 공급자가 발견되면 격리를 확인할 수 없어 실행을 중단합니다.

## 설치

PowerShell에서 GitHub 저장소를 지정해 설치하세요. 저장소에 접근할 수 있어야 합니다.

```powershell
dsh plugin --profile web add github:tchinso/dsh-codex --config.auto-install-peers=true
```

HTTPS 주소로 지정할 수도 있습니다.

```powershell
dsh plugin --profile web add git+https://github.com/tchinso/dsh-codex.git --config.auto-install-peers=true
```

`web`을 실제 사용하는 DSH 프로필 이름으로 바꾸고 설치 후 해당 프로필을 다시 시작하세요. `desktop` 프로필은 Desktop에 포함된 DSH 명령으로 관리합니다. 이 명령은 Codex가 아닌 DSH에 플러그인을 설치합니다.

## 모델 설정

Desktop 프로필에서는 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`의 기존 `dsh-codex` 항목에 `config`를 추가하거나 수정합니다. 다른 항목은 유지하세요.

```yaml
- id: dsh-codex
  name: 'dsh-codex'
  config:
    model: gpt-6.2-sol  # 예시: 비우거나 생략하면 Codex 기본 모델 사용
    planningEffort: high
    replanningEffort: high
    maxReplans: 15
    timeoutSeconds: 1500
    resume: true
```

플러그인의 `model` 설정이 Codex 기본 모델보다 우선합니다. 모델 이름은 설치된 Codex에서 사용할 수 있는 값으로 바꾸고, 변경 후 DSH를 다시 시작하세요.

`planningEffort`와 `replanningEffort`는 `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`를 지원하며 기본값은 `high`입니다. 설정값은 그대로 Codex에 전달되며 지원 여부는 설치된 Codex CLI 버전과 선택한 모델에 따라 다릅니다. `persistent`에도 `timeoutSeconds`가 적용됩니다.

`codex_plan`과 `codex_replan`이 대기 상태를 반환하면 하나의 `run_code` 안에서 `codex_wait`를 완료될 때까지 반복 호출합니다. 각 대기는 최대 30초이며, `run_code`의 제한 시간은 600000ms 또는 호스트에서 허용하는 최댓값으로 설정합니다. 시작된 작업은 `run_code`가 시간 초과되어도 계속되며 대기 루프를 다시 실행해 결과를 확인할 수 있습니다. Codex 자체에는 설정된 `timeoutSeconds`가 적용됩니다. 실행 중인 작업은 `codex_cancel`로 취소할 수 있으며, 새 명시적 작업을 시작해도 이전 작업이 취소됩니다. DSH 실행만 중지하면 백그라운드 Codex 작업은 계속될 수 있으므로 취소하려면 `codex_cancel`을 호출하세요.

DSH의 반복 도구 호출 알림은 정상적인 `codex_wait` 대기 중이나 완료 직후에도 나타날 수 있습니다. 플러그인은 마지막 대기 결과에 따라 계속 기다리거나 완료된 계획을 따르도록 안내합니다. 다른 도구의 반복 호출에 대한 알림은 그대로 적용됩니다.

## 업데이트와 삭제

GitHub의 새 커밋으로 업데이트하려면 아래의 `<전체-커밋-SHA>`를 사용할 커밋의 전체 SHA로 바꿔 실행한 뒤 프로필을 다시 시작하세요.

```powershell
dsh plugin --profile web add 'github:tchinso/dsh-codex#<전체-커밋-SHA>' --config.auto-install-peers=true
```

삭제하려면 다음 명령을 실행하고 DSH 프로필을 다시 시작하세요.

```powershell
dsh plugin --profile web remove dsh-codex
```

## 로컬 빌드

소스 디렉터리에서 다음 명령으로 빌드, 테스트, 패키징할 수 있습니다.

```powershell
npm install
npm run build
npm test
npm pack
dsh plugin --profile web add "file:$((Resolve-Path .\dsh-codex-0.7.2.tgz).Path)" --config.auto-install-peers=true
```

로컬 패키지를 업데이트할 때도 다시 빌드하고 패키징한 후 마지막 설치 명령을 실행하세요.

## 사용법

DSH 대화에서 `/`를 입력하면 스킬 자동완성 목록에서 `dsh-codex`를 선택할 수 있습니다. 직접 입력해도 됩니다.

```text
/dsh-codex 이 애플리케이션의 설정 화면을 개선해 줘.
```

기존의 `$dsh-codex`도 같은 방식으로 사용할 수 있습니다.

```text
$dsh-codex 이 애플리케이션의 설정 화면을 개선해 줘.
```

DSH 에이전트가 구현 전에 `codex_plan`을 호출합니다. Codex는 읽기 전용으로 작업을 조사하고 구현 방향과 기술적 선택을 결정합니다. DSH는 반환된 지시에 따라 코드를 작성하고 검증하며, 계획에 없는 판단이나 다음 단계의 방향이 필요하면 `codex_replan`으로 Codex에 물어봅니다. 호출은 DSH 도구 호출 기록에 나타나며 최종 검증 후 `codex_finish`를 호출합니다. 일반 대화에서는 Codex가 실행되지 않습니다. 계획 생성이 실패하면 작업을 중단하고 오류를 알립니다.

계획자는 관련 파일을 조사했다고 보고해야 합니다. 파일 조사에 실패했다고 보고하거나 조사 파일 목록을 비워 반환하면 계획을 성공으로 처리하지 않고 원인을 알립니다. 조사 여부는 모델의 응답에 의존하며 독립적인 파일 접근 증명은 아닙니다.

예상과 다른 상황에서 계획에 없는 중요한 결정을 내려야 하면 DSH는 계속 진행하기 전에 `codex_replan`을 호출해야 합니다. 같은 도구가 연속으로 실패하면 플러그인이 재계획 필요성을 검토하도록 한 번 알려 주지만 Codex를 자동 호출하지는 않습니다. DSH는 계획에 명시된 기계적인 수정 외의 판단을 Codex에 요청합니다. 계획이나 재계획 도구를 호출하는 시점은 모델이 지시를 따르는 데 의존하며, 플러그인이 다른 도구를 강제로 차단하지는 않습니다. 도구 호출이 기록되지 않았다면 해당 Codex 호출이 완료된 것으로 간주하지 마세요.

이전 대화가 필요한 요청에는 현재 세션의 최근 대화 일부가 제한적으로 포함됩니다. 중요한 결정은 요청에도 적어 주세요. 첨부파일은 내용을 텍스트로 설명해야 합니다.

### 연결 확인

DSH에서 `/dsh-codex-test`를 실행하면 플러그인과 Codex CLI의 실제 연결을 확인하고, 인증 결과, 설정된 모델과 계획 및 재계획 추론 수준, 샌드박스 상태를 보고합니다. Windows의 elevated 샌드박스에서는 Secondary Logon 서비스 상태도 확인합니다. 확인하지 못한 값은 unknown으로 표시하며, 모델이 지정되지 않으면 Codex 기본값으로 표시합니다. 이 검사는 짧은 모델 요청을 보내므로 사용량이 발생할 수 있습니다. 기존 CLI 설치를 찾아 일반 작업과 동일한 안전 검사를 사용하며, CLI를 설치하지 않습니다. 이 명령은 DSH가 플러그인과 필요한 주입 서비스를 불러온 경우에만 사용할 수 있으며, 플러그인 로드 실패 자체는 진단할 수 없습니다.

## 설정

DSH 플러그인 설정에서 Codex 모델, 계획 및 재계획 추론 노력, 최대 재계획 횟수, 호출 제한 시간, 세션 재개와 프롬프트 경로를 설정할 수 있습니다. 기본 추론 노력은 `high`, 제한 시간은 1500초입니다. `maxReplans`의 기본값은 15회입니다. 모델을 비워 두면 기존 Codex 기본 모델을 사용합니다. 재계획에는 세션 재개가 필요합니다.

[계획 프롬프트](prompts/plan.md)와 [재계획 프롬프트](prompts/replan.md)를 패키지 외부의 Markdown 파일로 복사하고 해당 경로를 설정하면 재빌드 없이 수정할 수 있으며 업데이트 후에도 유지됩니다.

## 격리와 작업 상태

Codex에 현재 작업 공간과 읽기 전용 샌드박스, 비대화형 승인 정책을 지정합니다. Windows의 Codex 샌드박스가 준비되지 않았으면 실행을 중단합니다. 로컬 테스트에서는 샌드박스 업데이트가 필요하다는 상태가 보고되었습니다. 모델만 호출하는 최소 테스트는 성공했지만 샌드박스 동작은 검증하지 못했습니다. 사전 검사와 CLI 실행 사이에 설정이 변경될 수 있으므로 사전 검사가 완전한 격리를 보장하지는 않습니다.

플러그인은 작업마다 정확한 Codex 세션을 재개하며, 동시 호출과 반복 장애, 재계획 횟수를 제한합니다. `codex_cancel`로 취소하거나 Codex 자체의 제한 시간이 지나면 플러그인이 시작한 프로세스를 종료하지만 Codex 대화 기록은 삭제하지 않습니다.

Git 변경 내용은 되돌리거나 임시 보관하지 않습니다. 플러그인은 파일 내용이나 diff 대신 제한된 작업 트리 메타데이터와 경로를 전달하며, Codex는 필요한 변경 내용을 직접 조사합니다. 작업 상태는 메모리에 저장되므로 DSH를 재시작하거나 플러그인을 다시 불러오면 중단된 작업을 자동으로 복구할 수 없습니다.

## 문제 해결

- **Codex를 찾을 수 없거나 인증에 실패한 경우:** 설치 오류 메시지와 npm 또는 pnpm 사용 가능 여부를 확인하고 위의 로그인 명령을 실행하세요.
- **CLI 설치가 계속 대기하는 경우:** 설치 프로세스가 비정상 종료되면 `%LOCALAPPDATA%\dsh-codex\codex-cli\.dsh-codex-install.lock`이 남을 수 있습니다. 다른 설치가 실행 중이지 않은지 확인한 후에만 해당 잠금 파일을 삭제하고 다시 시도하세요.
- **샌드박스가 준비되지 않은 경우:** Codex의 Windows 샌드박스 설정을 완료하거나 복구한 뒤 다시 시도하세요.
- **Secondary Logon이 비활성화된 경우:** Windows의 관리자 PowerShell에서 `Set-Service -Name seclogon -StartupType Manual`과 `Start-Service -Name seclogon`을 실행한 뒤 다시 시도하세요. 이는 Windows 전체의 서비스 설정을 변경합니다. 조직에서 관리하는 PC라면 관리자에게 문의하세요. 서비스가 정상이어도 다른 샌드박스 오류가 있을 수 있습니다.
- **설정을 안전하게 격리할 수 없는 경우:** Codex CLI 호환성과 프로젝트 및 관리 설정의 MCP 서버와 모델 공급자를 확인하세요.
- **모델이나 추론 노력이 거부된 경우:** 설치된 Codex CLI와 모델이 지원하는 값을 선택하세요.
- **플러그인을 찾을 수 없는 경우:** 설치한 DSH 프로필과 서비스 구성을 확인하고 해당 프로필을 다시 시작하세요.

## 호환성 제한

DSH 0.2.2-rc.5의 기본 스킬 호출 문법은 `/name`입니다. 이 플러그인은 `/dsh-codex`와 `$dsh-codex` 호출을 지원합니다. 계획과 재계획의 호출 시점은 설정된 DSH 모델이 지시를 따르는 데 달려 있습니다. DSH 0.3.0-rc.2에서는 격리된 프로필의 플러그인 등록을 확인했지만 실제 모델을 이용한 전체 작업 흐름은 검증하지 않았습니다. 최종 Codex 검토 기능은 구현하지 않았습니다.

