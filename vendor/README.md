# vendor

폰 페이지의 동시시작(together.js)이 쓰는 외부 라이브러리. CDN에서 부르지 않고 이 폴더의 사본을 사이트와 함께 올린다.

| 파일 | 출처 | 버전 | 라이선스 | sha256 |
| --- | --- | --- | --- | --- |
| `peerjs-1.5.5.min.js` | npm `peerjs` 1.5.5의 `dist/peerjs.min.js` (https://registry.npmjs.org/peerjs/-/peerjs-1.5.5.tgz, integrity `sha512-viMUCPDL6CSfOu0ZqVcFqbWRXNHIbv2lPqNbrBIjbFYrflebOjItJ4hPfhjnuUCstqciHVu9vVJ7jFqqKi/EuQ==`) | 1.5.5 | MIT (`peerjs-1.5.5.LICENSE`) | `7604d8c31bec4f134b0d15c2d80b1d095ea18af005354f439f14291fcd7b4168` |

파일은 패키지 그대로다(끝 줄의 `sourceMappingURL` 주석도 그대로, `.map`은 넣지 않았다). 받은 날: 2026-12-07.
버전을 바꿀 때는 파일 이름의 버전, `index.html`의 `<script>`, 이 표, `lab/tests/test_phone_page.py`의 이름 검사를 함께 바꾼다.
