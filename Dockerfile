FROM node:20-alpine

WORKDIR /app

# Paket bog'liqliklarini o'rnatish
COPY package*.json ./
RUN npm ci --omit=dev

# Loyiha fayllarini nusxalash
COPY . .

ENV NODE_ENV=production
ENV TZ=Asia/Tashkent

# Render Veb Porti
EXPOSE 8080

# 24/7 Node.js Bot va Veb Serverni ishga tushirish
CMD ["node", "--max-old-space-size=384", "bot.js"]
