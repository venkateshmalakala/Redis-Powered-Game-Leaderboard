FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
EXPOSE 3000
# Ensure curl is installed for the health check
RUN apk add --no-cache curl
CMD ["node", "server.js"]
