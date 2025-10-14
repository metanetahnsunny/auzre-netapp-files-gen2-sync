FROM node:18-alpine

WORKDIR /app

# 의존성 파일 복사 및 설치
COPY package*.json ./
RUN npm ci --only=production

# 애플리케이션 코드 복사
COPY index.js ./

# Node.js 사용자로 실행
USER node

# 애플리케이션 실행
CMD ["node", "index.js"]
