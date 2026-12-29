// 原生部署的静态站点和同域 API 网关。此进程不需要读取数据库或管理员密钥。
package main

import (
	"crypto/tls"
	"flag"
	"fmt"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"strings"
	"time"

	"golang.org/x/crypto/acme/autocert"

	"one-api/common/uploadlimit"
)

func publicSite(root *os.Root, backend *url.URL) http.Handler {
	maxBytes := uploadlimit.RequestBytes()
	proxy := &httputil.ReverseProxy{
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(backend)
			request.Out.Host = request.In.Host
			request.Out.Header.Del("X-Real-IP")
			request.SetXForwarded()
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
		p := r.URL.Path
		if strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/v1/") {
			if r.ContentLength > maxBytes {
				http.Error(w, "上传文件过大", http.StatusRequestEntityTooLarge)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
			proxy.ServeHTTP(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "仅允许读取静态文件", http.StatusMethodNotAllowed)
			return
		}
		name := strings.TrimPrefix(path.Clean("/"+p), "/")
		if name == "" || path.Ext(name) == "" && !strings.HasPrefix(name, "assets/") {
			name = "index.html"
		}
		file, err := root.Open(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		switch {
		case name == "index.html" || name == "sw.js":
			w.Header().Set("Cache-Control", "no-cache")
		case strings.HasPrefix(name, "assets/"):
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		http.ServeContent(w, r, name, info.ModTime(), file)
	})
}

func main() {
	web := flag.String("root", "/usr/local/lib/gouo/www", "前台静态目录")
	localPort := flag.Int("port", 8080, "前台回环端口")
	apiPort := flag.Int("api-port", 3000, "后端回环端口")
	flag.Parse()
	root, err := os.OpenRoot(*web)
	if err != nil {
		log.Fatal(err)
	}
	defer root.Close()
	site := publicSite(root, &url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", *apiPort)})
	local := &http.Server{Addr: fmt.Sprintf("127.0.0.1:%d", *localPort), Handler: site, ReadHeaderTimeout: 10 * time.Second}
	domain := os.Getenv("GOUO_SITE_DOMAIN")
	if domain == "" {
		log.Fatal(local.ListenAndServe())
	}
	manager := &autocert.Manager{
		Prompt:     autocert.AcceptTOS,
		Cache:      autocert.DirCache("/var/lib/gouo-web/certs"),
		HostPolicy: autocert.HostWhitelist(domain),
	}
	redirect := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://"+domain+r.URL.RequestURI(), http.StatusPermanentRedirect)
	})
	plain := &http.Server{Addr: ":80", Handler: manager.HTTPHandler(redirect), ReadHeaderTimeout: 10 * time.Second}
	secure := &http.Server{Addr: ":443", TLSConfig: manager.TLSConfig(), ReadHeaderTimeout: 10 * time.Second}
	secure.TLSConfig.MinVersion = tls.VersionTLS12
	secure.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Host, domain) && !strings.EqualFold(r.Host, domain+":443") {
			http.Error(w, "站点域名不匹配", http.StatusMisdirectedRequest)
			return
		}
		site.ServeHTTP(w, r)
	})
	go func() { log.Fatal(local.ListenAndServe()) }()
	go func() { log.Fatal(plain.ListenAndServe()) }()
	log.Fatal(secure.ListenAndServeTLS("", ""))
}
