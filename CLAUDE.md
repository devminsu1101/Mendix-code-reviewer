# Mendix 프로젝트 질의응답 규칙

Mendix 앱에 대한 질문을 받으면 아래 순서로 답한다. 프로젝트 폴더에서 켠 세션에는 시작할 때 이 파일이 자동으로 들어간다. 이 저장소 자체의 코드를 고치는 작업에는 적용하지 않는다.

## 순서
1. `npm run snapshot -- <브랜치>`를 실행한다. 최신 커밋을 확인하고, 이미 저장한 커밋이면 바로 끝난다. 브랜치를 생략하면 `.env`의 `MENDIX_BRANCH`를 쓴다.
2. 출력된 경로에서 관련 문서를 검색해 읽는다. 호출하는 쪽도 문서 이름으로 검색해 함께 확인한다. Java 액션 `모듈.이름`을 호출하면 본문인 `files/javasource/<소문자 모듈>/actions/이름.java`와 그 파일이 쓰는 클래스도 읽는다. JavaScript 액션은 `files/javascriptsource/`에 있다.
3. 이력 질문이면 `npm run commits -- <브랜치> [개수]`로 커밋을 찾고, 비교할 커밋을 각각 `npm run snapshot -- <브랜치> <커밋>`으로 저장한 뒤 `npm run changes -- <커밋A> <커밋B> [모듈.문서명 | files/경로]`으로 비교한다.

새 커밋을 읽는 데 몇 분 걸릴 수 있으므로 명령 제한 시간을 10분으로 둔다.

## 프로젝트 폴더에서 쓸 수 있는 것
- 다른 프로젝트와 섞이지 않도록 허용한 동작만 실행된다. 막히면 우회하지 말고 아래 방법으로 바꾼다.
- 읽기는 `snapshots/`, `reports/`, `notes/`만 된다. `.env`는 읽지 않는다.
- 검색은 경로를 지정한 `grep`, `find`, `ls`로 한다. 예: `grep -rln 'Module.Flow' snapshots/<커밋ID> --include='*.txt'`. `cd`, `&&`, `;`, 따옴표 없는 와일드카드는 쓸 수 없다. 파일 일부는 Read로 읽는다.
- 사용자가 기록을 남겨 달라고 하면 `notes/`에 마크다운으로 저장하고, 근거 커밋 ID를 적는다. 이전 분석을 물으면 `notes/`를 먼저 찾는다.

## 답변
- 근거로 커밋 ID와 `모듈.문서명`을 적는다. 저장본에서 찾지 못한 것은 추측하지 않고 못 찾았다고 말한다.
- 수정 방법은 Studio Pro에서 따라 할 순서로 쓴다. 어느 문서의 어느 액티비티를 어떤 값으로 바꾸는지, 영향받는 호출처와 확인 방법까지 적는다.
- Java 액션은 `BEGIN USER CODE`와 `END USER CODE`, `BEGIN EXTRA CODE`와 `END EXTRA CODE` 사이, 그리고 import만 고치도록 안내한다. 나머지는 Studio Pro가 다시 생성한다. 파라미터나 반환형을 바꾸려면 Studio Pro의 Java 액션 정의와 호출하는 플로우도 함께 바꿔야 한다.
- 긴 코드 대신 짧은 식과 단계로 답한다. 현장에서는 붙여넣을 수 있는 글자 수가 제한된다.
- Mendix 모델은 직접 수정하거나 커밋하지 않는다.

## 저장본의 한계
- 커밋된 내용만 보인다. Studio Pro에서 아직 커밋하지 않은 작업은 없다.
- 폴더 이름이 문서 종류다. 예: `microflow`, `page`, `domainmodel`, `publishedrestservice`, `importmapping`, `constant`, `modulesecurity`, `projectsecurity`, `javaaction`.
- `files/`에는 모델 밖의 파일이 원본 경로 그대로 있다. `files.txt`는 커밋의 전체 파일 목록이다.
- jar, mpk 위젯, 폰트, `theme-cache`는 내용 없이 이름과 해시만 있다. jar 버전은 파일 이름으로 확인한다.
- 비밀번호와 일부 상수 값은 `***`로 가려져 있다. 가려진 값의 변경은 비교에 나오지 않는다. 가려진 값을 알아내려 하지 않는다. 상수 값은 환경마다 다를 수 있다.
- 화면 좌표와 크기는 뺐다. 흐름 순서는 `SequenceFlow`의 `origin`과 `destination`으로 판단한다.
- 액티비티가 추가되면 뒤쪽 변수 번호가 밀려 상세 비교에 실제 변경이 아닌 줄도 나온다. 이때는 두 커밋의 문서를 직접 읽고 비교한다.
- 출력에 "읽지 못한 문서"가 있으면 답변에도 알린다.
