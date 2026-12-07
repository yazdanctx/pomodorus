package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/yazdanctx/pomodorus/server/internal/httpapi"
)

func operator(t *testing.T, handler http.HandlerFunc) string {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://")
}

func TestCodePrintsWhatTheServerMinted(t *testing.T) {
	var asked string
	addr := operator(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/code" {
			t.Errorf("asked %s %s, want POST /code", r.Method, r.URL.Path)
		}
		var body struct{ Email string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		asked = body.Email
		_ = json.NewEncoder(w).Encode(httpapi.MintedCode{
			Code: "123456", ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
		})
	})

	var out, errs bytes.Buffer
	if status := runCode(addr, []string{"someone@example.com"}, &out, &errs); status != 0 {
		t.Fatalf("exit %d: %s", status, errs.String())
	}
	if asked != "someone@example.com" {
		t.Errorf("asked for %q", asked)
	}
	if first := strings.SplitN(out.String(), "\n", 2)[0]; first != "123456" {
		t.Errorf("first line = %q, want the code alone", first)
	}
}

func TestCodeSaysWhenTheAddressIsNotOne(t *testing.T) {
	addr := operator(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_email"}`))
	})

	var out, errs bytes.Buffer
	if status := runCode(addr, []string{"nope"}, &out, &errs); status != 1 {
		t.Fatalf("exit %d, want 1", status)
	}
	if !strings.Contains(errs.String(), "not an email address") {
		t.Errorf("stderr = %q", errs.String())
	}
	if out.Len() != 0 {
		t.Errorf("printed %q on failure", out.String())
	}
}

func TestCodeSaysWhenNothingIsListening(t *testing.T) {
	var out, errs bytes.Buffer
	if status := runCode("127.0.0.1:1", []string{"a@example.com"}, &out, &errs); status != 1 {
		t.Fatalf("exit %d, want 1", status)
	}
	if !strings.Contains(errs.String(), "is the server running") {
		t.Errorf("stderr = %q", errs.String())
	}
}

func TestCodeWantsExactlyOneAddress(t *testing.T) {
	for _, args := range [][]string{nil, {"a@example.com", "b@example.com"}} {
		var out, errs bytes.Buffer
		if status := runCode("127.0.0.1:1", args, &out, &errs); status != 2 {
			t.Errorf("%v: exit %d, want 2", args, status)
		}
		if !strings.Contains(errs.String(), "usage:") {
			t.Errorf("%v: no usage on stderr", args)
		}
	}
}
