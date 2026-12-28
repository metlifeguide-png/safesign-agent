# SafeSign Agent — Multi-stage 빌드
#   1단계(build):   node:22-alpine 에서 Vite 정적 빌드
#   2단계(runtime): nginx:1.27-alpine 로 dist/ 만 서빙 (Node·소스·node_modules 없음)
# 이 앱은 브라우저 안에서만 분석하는 정적 SPA이므로 서버 쪽 비밀값이 필요 없다.
# API 키는 사용자가 화면에서 직접 입력(BYOK)하며 이미지·빌드 결과에 넣지 않는다.

# ───────────── 1단계: build ─────────────
FROM node:22-alpine AS build
WORKDIR /app

# 의존성 먼저 설치 (lock 파일 기준 재현 빌드, 레이어 캐시 활용)
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# 빌드에 필요한 파일만 복사 (호스트 node_modules·.env·.briefs 등은 들어오지 않는다)
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src

RUN npm run build

# ───────────── 2단계: runtime ─────────────
FROM nginx:1.27-alpine AS runtime

# 기본 설정을 보안 헤더가 들어간 설정으로 교체
RUN rm -f /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q --spider http://127.0.0.1/healthz || exit 1

CMD ["nginx", "-g", "daemon off;"]
