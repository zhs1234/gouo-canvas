package main

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestNativeGateway(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "index.html"), []byte("site"), 0600))
	require.NoError(t, os.Mkdir(filepath.Join(dir, "assets"), 0700))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "assets", "app.js"), []byte("bundle"), 0600))
	root, err := os.OpenRoot(dir)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, root.Close()) })
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Seen-Host", r.Host)
		w.Header().Set("Seen-Proto", r.Header.Get("X-Forwarded-Proto"))
		_, _ = w.Write([]byte(r.URL.RequestURI()))
	}))
	t.Cleanup(upstream.Close)
	target, err := url.Parse(upstream.URL)
	require.NoError(t, err)
	t.Setenv("GOUO_MAX_REQUEST_MIB", "")
	handler := publicSite(root, target)
	for _, test := range []struct {
		limit string
		size  int64
		code  int
	}{
		{"", 34 << 20, http.StatusOK},
		{"", 128<<20 + 1, http.StatusRequestEntityTooLarge},
		{"2", 2 << 20, http.StatusOK},
		{"48", 48<<20 + 1, http.StatusRequestEntityTooLarge},
		{"invalid", 128<<20 + 1, http.StatusRequestEntityTooLarge},
	} {
		t.Setenv("GOUO_MAX_REQUEST_MIB", test.limit)
		req := httptest.NewRequest(http.MethodPost, "/v1/images/edits", nil)
		if test.code == http.StatusOK {
			req.Body = io.NopCloser(bytes.NewReader(make([]byte, test.size)))
		}
		req.ContentLength = test.size
		out := httptest.NewRecorder()
		publicSite(root, target).ServeHTTP(out, req)
		require.Equal(t, test.code, out.Code)
	}
	for _, test := range []struct {
		path string
		code int
		body string
	}{
		{"/", 200, "site"},
		{"/panel", 200, "site"},
		{"/user/reset", 200, "site"},
		{"/assets/app.js", 200, "bundle"},
		{"/assets/missing.js", 404, "404 page not found\n"},
		{"/api/status?x=1", 200, "/api/status?x=1"},
		{"/v1/models", 200, "/v1/models"},
	} {
		t.Run(test.path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "https://app.example.org"+test.path, nil)
			out := httptest.NewRecorder()
			handler.ServeHTTP(out, req)
			require.Equal(t, test.code, out.Code)
			require.Equal(t, test.body, out.Body.String())
			require.Equal(t, "DENY", out.Header().Get("X-Frame-Options"))
			if test.body == test.path {
				require.Equal(t, "app.example.org", out.Header().Get("Seen-Host"))
				require.Equal(t, "https", out.Header().Get("Seen-Proto"))
			}
		})
	}
}
