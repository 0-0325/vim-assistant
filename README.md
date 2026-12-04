# VIM 비서

아이패드에서 [ValueInvestingMentor](https://github.com/0-0325/ValueInvestingMentor) 레포를 읽으며 Claude와 대화하는 개인용 웹앱(PWA)입니다.

- 서버가 없습니다. 브라우저가 Anthropic API와 GitHub API를 직접 부릅니다.
- Anthropic API 키와 GitHub 토큰은 **그 기기 브라우저(localStorage)에만** 저장됩니다. 이 레포에는 어떤 키도 없습니다.
- 대화 기록은 그 기기의 IndexedDB에 남습니다.
- 레포는 읽기만 합니다 (파일 목록, 파일 읽기, grep, 코드 검색, 최근 커밋).

## 아이패드 설정

1. Safari로 배포 주소를 엽니다.
2. 공유 버튼 → **홈 화면에 추가**.
3. 앱을 열고 설정(⚙︎)에 두 키를 넣고 **연결 확인** → **저장**.
   - GitHub 토큰: <https://github.com/settings/personal-access-tokens/new> → Only select repositories → `ValueInvestingMentor` → Repository permissions의 **Contents: Read-only**.
   - Anthropic 키: <https://console.anthropic.com/settings/keys>.

## 개발

```bash
npm install
npm run dev     # 로컬
npm run build   # dist/
```

`main`에 올리면 GitHub Actions(`.github/workflows/deploy.yml`)가 빌드해 GitHub Pages로 배포합니다.

## 구조

| 파일 | 하는 일 |
|---|---|
| `src/chat.js` | Claude 호출, 도구 사용 루프, 시스템 프롬프트, 모델 목록 |
| `src/github.js` | 읽기 전용 GitHub 도구 |
| `src/store.js` | 설정(localStorage), 대화(IndexedDB) |
| `src/main.js` | 화면 |
