package config

import "testing"

func TestLoad(t *testing.T) {
	tests := []struct {
		name    string
		env     map[string]string
		wantErr bool
		check   func(t *testing.T, c Config)
	}{
		{
			name: "defaults are the local docker-compose stack",
			env:  map[string]string{},
			check: func(t *testing.T, c Config) {
				if c.Addr != ":8081" {
					t.Errorf("Addr = %q, want :8081", c.Addr)
				}
				if !c.IsDev() {
					t.Error("expected development by default")
				}
				if c.FastSessions {
					t.Error("fast sessions must be off unless asked for")
				}
			},
		},
		{
			name: "fast sessions in production is refused",
			env: map[string]string{
				"ENV":           "production",
				"FAST_SESSIONS": "1",
			},
			// A client cannot ask for a fast session, but an env var could —
			// and a production deployment that credits three-second sessions
			// at twenty-five minutes mints focus time out of nothing.
			wantErr: true,
		},
		{
			name:    "an unknown ENV is refused rather than assumed",
			env:     map[string]string{"ENV": "staging"},
			wantErr: true,
		},
		{
			name: "fast sessions in development is allowed",
			env: map[string]string{
				"ENV":           "development",
				"FAST_SESSIONS": "1",
			},
			check: func(t *testing.T, c Config) {
				if !c.FastSessions {
					t.Error("expected fast sessions to be on")
				}
			},
		},
		{
			name: "no VAPID keys in development is a missing feature, not an error",
			env:  map[string]string{},
			check: func(t *testing.T, c Config) {
				if c.VAPID.Configured() {
					t.Error("expected push to be off with no keys")
				}
			},
		},
		{
			name: "production without VAPID keys is refused",
			// The install prompt promises a bell that reaches a closed tab.
			// Shipping without the keys is shipping that promise broken, and
			// nothing about it looks wrong until somebody waits out a pomodoro.
			env:     map[string]string{"ENV": "production"},
			wantErr: true,
		},
		{
			name: "half a keypair is refused",
			env: map[string]string{
				"VAPID_PUBLIC_KEY": "public",
				"VAPID_SUBJECT":    "mailto:someone@example.com",
			},
			wantErr: true,
		},
		{
			name: "a VAPID subject that is not a way to reach anybody is refused",
			env: map[string]string{
				"VAPID_PUBLIC_KEY":  "public",
				"VAPID_PRIVATE_KEY": "private",
				"VAPID_SUBJECT":     "someone@example.com",
			},
			wantErr: true,
		},
		{
			name: "a whole keypair turns push on",
			env: map[string]string{
				"VAPID_PUBLIC_KEY":  "public",
				"VAPID_PRIVATE_KEY": "private",
				"VAPID_SUBJECT":     "mailto:someone@example.com",
			},
			check: func(t *testing.T, c Config) {
				if !c.VAPID.Configured() {
					t.Error("expected push to be on")
				}
			},
		},
		{
			name: "whitespace-only values fall back rather than being honoured",
			env:  map[string]string{"ADDR": "   "},
			check: func(t *testing.T, c Config) {
				if c.Addr != ":8081" {
					t.Errorf("Addr = %q, want the default", c.Addr)
				}
			},
		},
		{
			name: "no proxy means the forwarded headers are read from nowhere",
			env:  map[string]string{},
			check: func(t *testing.T, c Config) {
				if c.TrustedProxyHops != 0 {
					t.Errorf("TrustedProxyHops = %d, want 0 with nothing in front", c.TrustedProxyHops)
				}
			},
		},
		{
			name: "trusting the headers means one proxy unless told otherwise",
			env:  map[string]string{"TRUST_PROXY_HEADERS": "1"},
			check: func(t *testing.T, c Config) {
				if c.TrustedProxyHops != 1 {
					t.Errorf("TrustedProxyHops = %d, want 1", c.TrustedProxyHops)
				}
			},
		},
		{
			name: "a CDN in front of the proxy is two hops",
			env: map[string]string{
				"TRUST_PROXY_HEADERS": "1",
				"TRUSTED_PROXY_HOPS":  "2",
			},
			check: func(t *testing.T, c Config) {
				if c.TrustedProxyHops != 2 {
					t.Errorf("TrustedProxyHops = %d, want 2", c.TrustedProxyHops)
				}
			},
		},
		{
			// It says the operator believes there is a proxy in front. Reading
			// the peer address anyway would be the header silently ignored.
			name:    "a hop count without trusting the headers is refused",
			env:     map[string]string{"TRUSTED_PROXY_HOPS": "2"},
			wantErr: true,
		},
		{
			// "Trust the headers, but count back past nobody" is a request to
			// read whatever the caller wrote.
			name: "zero hops is refused",
			env: map[string]string{
				"TRUST_PROXY_HEADERS": "1",
				"TRUSTED_PROXY_HOPS":  "0",
			},
			wantErr: true,
		},
		{
			name: "a hop count that is not a number is refused",
			env: map[string]string{
				"TRUST_PROXY_HEADERS": "1",
				"TRUSTED_PROXY_HOPS":  "one",
			},
			wantErr: true,
		},
		{
			name: "codes are mailed and the operator listens on loopback by default",
			env:  map[string]string{},
			check: func(t *testing.T, c Config) {
				if c.ManualLoginCodes() {
					t.Error("codes must be mailed unless asked otherwise")
				}
				if c.AdminAddr != DefaultAdminAddr {
					t.Errorf("AdminAddr = %q, want %q", c.AdminAddr, DefaultAdminAddr)
				}
			},
		},
		{
			name: "codes can be handed out by hand",
			env:  map[string]string{"LOGIN_CODES": "manual"},
			check: func(t *testing.T, c Config) {
				if !c.ManualLoginCodes() {
					t.Error("LOGIN_CODES=manual did not turn mail off")
				}
			},
		},
		{
			name:    "an unknown delivery is refused rather than assumed",
			env:     map[string]string{"LOGIN_CODES": "sms"},
			wantErr: true,
		},
		{
			name: "the operator may listen on IPv6 loopback",
			env:  map[string]string{"ADMIN_ADDR": "[::1]:9000"},
			check: func(t *testing.T, c Config) {
				if c.AdminAddr != "[::1]:9000" {
					t.Errorf("AdminAddr = %q", c.AdminAddr)
				}
			},
		},
		{
			// It mints a code for any address without asking who is calling.
			name:    "an operator address on every interface is refused",
			env:     map[string]string{"ADMIN_ADDR": ":8091"},
			wantErr: true,
		},
		{
			name:    "an operator address on a routable interface is refused",
			env:     map[string]string{"ADMIN_ADDR": "10.0.0.5:8091"},
			wantErr: true,
		},
		{
			name:    "an operator address that is not host:port is refused",
			env:     map[string]string{"ADMIN_ADDR": "localhost"},
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			for k, v := range tc.env {
				t.Setenv(k, v)
			}
			// Setenv only sets what the case named; clear the rest so the
			// developer's own shell cannot change the result.
			for _, k := range []string{
				"ENV", "ADDR", "DATABASE_URL", "FAST_SESSIONS",
				"VAPID_SUBJECT", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY",
				"TRUST_PROXY_HEADERS", "TRUSTED_PROXY_HOPS",
				"LOGIN_CODES", "ADMIN_ADDR",
			} {
				if _, ok := tc.env[k]; !ok {
					t.Setenv(k, "")
				}
			}

			c, err := Load()
			if tc.wantErr {
				if err == nil {
					t.Fatal("expected an error, got none")
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.check != nil {
				tc.check(t, c)
			}
		})
	}
}
