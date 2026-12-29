FROM --platform=$BUILDPLATFORM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV VITE_GOUO_BACKEND_URL=
RUN npm run build

FROM nginx:1.29-alpine
ENV GOUO_MAX_REQUEST_MIB=128 NGINX_ENVSUBST_FILTER=^GOUO_MAX_REQUEST_MIB$
COPY deploy/nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 80
