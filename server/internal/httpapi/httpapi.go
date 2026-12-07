// Package httpapi wires the HTTP surface: the JSON API, and behind it the
// embedded client.
//
// Every mutation is an ordinary POST with a real status code. Nothing here is
// RPC over a socket — the socket, when it arrives, only pushes facts.
package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/yazdanctx/pomodorus/server/internal/auth"
	"github.com/yazdanctx/pomodorus/server/internal/clock"
	"github.com/yazdanctx/pomodorus/server/internal/config"
	"github.com/yazdanctx/pomodorus/server/internal/live"
	"github.com/yazdanctx/pomodorus/server/internal/mail"
	"github.com/yazdanctx/pomodorus/server/internal/push"
	"github.com/yazdanctx/pomodorus/server/internal/ratelimit"
	"github.com/yazdanctx/pomodorus/server/internal/store/db"
	"github.com/yazdanctx/pomodorus/server/internal/web"
)

// The deadlines this server is listened on with. They live here rather than in
// cmd/server so that the test harness stands the server up in the same shape
// the binary does, and so there is one place to read them.
const (
	// Long enough for a phone on a bad connection to finish its headers.
	ReadHeaderTimeout = 10 * time.Second

	// The whole request, headers and body together.
	//
	// readJSON already caps a body at 64 KB, but a size limit is not a time
	// limit: a caller sending one byte a second is inside every bound the
	// handlers have and still holds a connection and a goroutine indefinitely.
	// Thirty seconds is far more than any real client needs for a few hundred
	// bytes.
	//
	// It is safe for the WebSocket, which is why there is no WriteTimeout to
	// match it. Both are deadlines on the underlying connection, and net/http
	// clears them when the connection is hijacked for the upgrade
	// (server.go, hijackLocked) — so what governs the socket afterwards is the
	// write deadline in send() and the keepalive, which it sets for itself. A
	// WriteTimeout would be no more dangerous, and is left off only because
	// nothing here writes slowly enough to need one.
	ReadTimeout = 30 * time.Second

	// Between requests on a kept-alive connection.
	IdleTimeout = 120 * time.Second
)

// Deps is everything the server does not construct for itself. The clock and
// the mailer are here so that a test can drive both: advancing the clock is
// what makes the timer testable instantly, and an in-memory mailer is what
// makes the login flow readable end to end.
type Deps struct {
	Config config.Config
	DB     *pgxpool.Pool
	Log    *slog.Logger
	Clock  clock.Clock
	Mailer mail.Mailer

	// Live is fan-out to the sockets. It defaults to the in-process hub, which
	// is all a single instance needs; this field is the seam a second instance
	// would swap for Postgres LISTEN/NOTIFY, and the handlers would not notice.
	Live live.Broadcaster

	// Client is the built React client, defaulting to the one embedded in the
	// binary. It is a seam so that a test can stand up a shell and assert on
	// the HTML this server actually serves — in development it is empty and
	// Vite serves the client itself.
	Client fs.FS

	// SocketPing is the keepalive interval, defaulting to DefaultSocketPing. It
	// is real time rather than the injected clock — it is a fact about the
	// network and the proxy in front of it, not about the timer — so a test
	// that wants to watch a socket idle turns it down instead of moving a clock.
	SocketPing time.Duration

	// PushSender delivers a notification to one device, defaulting to the real
	// encrypted post at the browser's push service — and to nothing at all
	// when this deployment has no VAPID keypair. A test supplies one that
	// records, which is what makes "this device was told" observable without a
	// push service, a network or a browser.
	PushSender push.Sender

	// MaxSockets is the ceiling on concurrent WebSocket connections, defaulting
	// to maxOpenSockets. It is a fact about how much this process can carry
	// rather than about the timer, so — like SocketPing — a test that wants to
	// watch the ceiling turn somebody away turns it down instead of opening
	// five thousand connections.
	MaxSockets int

	// PushDelay is how the notifier waits for a bell, defaulting to real time.
	// It is the one thing in the app the injected clock cannot express — a
	// fixed clock never arrives anywhere — so a test hands over a wait it
	// fires by hand.
	PushDelay push.Delay
}

type Server struct {
	cfg        config.Config
	db         *pgxpool.Pool
	q          *db.Queries
	log        *slog.Logger
	clock      clock.Clock
	auth       *auth.Service
	live       live.Broadcaster
	socketPing time.Duration
	client     fs.FS
	mux        *http.ServeMux

	// The mux with the response headers and the per-address backstop wrapped
	// around it, built once so that serving a request is not building a handler
	// chain.
	handler http.Handler

	// What one caller may cost. See limits.go for why these two are keyed
	// differently, and why only one of them is tight.
	writes     *ratelimit.Window
	requests   *ratelimit.Window
	sockets    openSockets
	maxSockets int64

	// The pending bells. Nil when this deployment cannot send any, which every
	// call site treats as a Notifier that does nothing rather than branching.
	push *push.Notifier
}

func New(deps Deps) *Server {
	queries := db.New(deps.DB)
	s := &Server{
		cfg:        deps.Config,
		db:         deps.DB,
		q:          queries,
		log:        deps.Log,
		clock:      deps.Clock,
		auth:       auth.NewService(queries, deps.Clock, mailerFor(deps)),
		live:       deps.Live,
		socketPing: deps.SocketPing,
		client:     deps.Client,
		mux:        http.NewServeMux(),
		writes:     ratelimit.New(time.Minute, maxWritesPerMinute),
		requests:   ratelimit.New(time.Minute, maxRequestsPerMinute),
	}
	if s.live == nil {
		s.live = live.NewHub()
	}
	if s.socketPing <= 0 {
		s.socketPing = DefaultSocketPing
	}
	s.maxSockets = int64(deps.MaxSockets)
	if s.maxSockets <= 0 {
		s.maxSockets = maxOpenSockets
	}
	s.push = newNotifier(deps, queries)
	s.routes()
	s.handler = s.hardened(s.limited(s.mux))
	return s
}

// mailerFor is the mailer login codes go out through, or none at all when the
// operator hands them out by hand. A nil mailer is what tells auth not to mint
// on request — see auth.Service.RequestCode.
func mailerFor(deps Deps) mail.Mailer {
	if deps.Config.ManualLoginCodes() {
		return nil
	}
	return deps.Mailer
}

// newNotifier builds the pending-bell timers, or nothing.
//
// Nothing is the honest answer for a deployment with no VAPID keypair: there
// is no address it could send from, so arming a timer would be arranging to
// fail silently in twenty-five minutes. `push.New` returns a nil *Notifier for
// that, and every call site is written to accept one.
func newNotifier(deps Deps, queries *db.Queries) *push.Notifier {
	sender := deps.PushSender
	if sender == nil && deps.Config.VAPID.Configured() {
		sender = push.NewWebPush(push.VAPID(deps.Config.VAPID))
	}
	if sender == nil {
		return nil
	}
	return push.New(push.Deps{
		Store:  pushStore{q: queries},
		Sender: sender,
		Delay:  deps.PushDelay,
		Clock:  deps.Clock,
		Log:    deps.Log,
	})
}

// Start rebuilds the pending notifications from the database, which is the one
// thing this server does at boot beyond listening.
//
// It is a rebuild rather than a recovery: nothing was lost, because nothing
// here was ever state. Every session is still exactly what its row plus now()
// says it is, and what the restart cost is a courtesy — the notification for a
// bell that would otherwise have gone off unannounced.
func (s *Server) Start(ctx context.Context) error {
	if err := s.push.Restore(ctx); err != nil {
		return err
	}
	if n := s.push.Pending(); n > 0 {
		s.log.Info("push: rebuilt pending bells", "count", n)
	}

	// The other thing a boot is good for: throwing away the auth rows that can
	// no longer mean anything. Logged rather than returned, because a table
	// that did not get tidied is not a reason to refuse to serve — see
	// auth.Sweep for why nothing here can affect an answer.
	if swept, err := s.auth.Sweep(ctx); err != nil {
		s.log.Error("sweep expired auth rows", "error", err)
	} else if swept.Sessions > 0 || swept.Codes > 0 {
		s.log.Info("swept expired auth rows", "sessions", swept.Sessions, "codes", swept.Codes)
	}
	return nil
}

// Close stops the pending timers. Losing them is what a restart does anyway;
// this only keeps a shutdown from leaving them running behind it.
func (s *Server) Close() { s.push.Close() }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /api/health", s.health)

	s.mux.HandleFunc("POST /api/auth/request-code", s.requestCode)
	s.mux.HandleFunc("POST /api/auth/verify", s.verifyCode)
	s.mux.HandleFunc("POST /api/auth/sign-out", s.signOut)
	s.mux.HandleFunc("GET /api/me", s.me)
	s.mux.HandleFunc("POST /api/handle", s.claimHandle)

	s.mux.HandleFunc("GET /api/categories", s.listCategories)
	s.mux.HandleFunc("POST /api/categories", s.createCategory)
	s.mux.HandleFunc("POST /api/categories/{id}", s.updateCategory)
	s.mux.HandleFunc("POST /api/categories/{id}/delete", s.deleteCategory)

	// The intervals are read with the timer state rather than on their own —
	// they are part of what the timer is — so there is a write here and no read.
	s.mux.HandleFunc("POST /api/intervals", s.setIntervals)

	// The one public read in the app: who is working right now. No auth, because
	// it is the landing page's own content and most of its readers have never
	// signed in.
	s.mux.HandleFunc("GET /api/feed", s.getFeed)

	// A public, read-only page at a name somebody can send. No auth, for the
	// same reason the feed has none: a link that only works for its owner is
	// not a link.
	s.mux.HandleFunc("GET /api/profile/{handle}", s.getProfile)

	s.mux.HandleFunc("GET /api/session", s.getSession)
	s.mux.HandleFunc("POST /api/session/start", s.startSession)
	s.mux.HandleFunc("POST /api/session/{id}/cancel", s.cancelSession)
	s.mux.HandleFunc("POST /api/session/{id}/confirm", s.confirmSession)

	// The bell reaching a closed tab: the key a browser needs before it can
	// subscribe, and the subscription it hands back. Both are ordinary HTTP,
	// like every other write — what makes this feature unusual is only that
	// something eventually happens without a request, and that lives entirely
	// in the notifier.
	s.mux.HandleFunc("GET /api/push/key", s.pushKey)
	s.mux.HandleFunc("POST /api/push/subscribe", s.subscribePush)

	// The one route that is not HTTP-shaped, and it carries nothing upstream:
	// facts are pushed down it, and every change still arrives as one of the
	// posts above. Open to visitors, who receive the feed and nothing else.
	s.mux.HandleFunc("GET /ws", s.socket)

	// The client, and with it the only HTML this server writes: the public
	// routes carry link-preview tags injected into the shell on the way out.
	if h, ok := web.Handler(web.Options{
		Files:       s.client,
		Origin:      s.origin,
		KnownHandle: s.knownHandle,
	}); ok {
		s.mux.Handle("/", h)
	} else {
		s.mux.HandleFunc("/", s.noClient)
	}
}

// origin is the absolute base of a link to this server, as the caller reached
// it. The scheme is read off the connection the same way the session cookie's
// Secure flag is, so a link shared from behind the TLS proxy is https.
func (s *Server) origin(r *http.Request) string {
	scheme := "http"
	if s.isHTTPS(r) {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

// knownHandle says whether a profile link points at somebody. A failed lookup
// is a no: the page renders either way, and the cost is a preview that
// describes the app instead of the person.
func (s *Server) knownHandle(ctx context.Context, handle string) bool {
	// A shorter budget than any handler's, deliberately: this query is not
	// what the reader came for, and a slow database should cost the preview
	// rather than hold the page open waiting to describe it.
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	name := handle
	if _, err := s.q.UserByHandle(ctx, &name); err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			s.log.Error("preview lookup", "error", err)
		}
		return false
	}
	return true
}

// now is the instant handlers reason from and every response reports. It reads
// the injected clock, which is what makes the whole timer testable by moving
// one value — a handler that needs two timestamps to agree reads this once
// into a variable rather than calling it twice.
func (s *Server) now() time.Time { return s.clock.Now() }

// healthResponse is deliberately the smallest thing that answers the only
// question asked of this endpoint: is this process up, and can it reach the
// database. It is unauthenticated — the platform's health check runs as nobody
// — so everything on it is something anybody may read.
//
// What used to be here and is not any more: the account count, and which
// environment this is. Neither was ever read by the client or by the health
// check, and both are the sort of thing that is only ever interesting to
// somebody deciding whether this deployment is worth their time.
type healthResponse struct {
	OK bool `json:"ok"`
	// The clock every client corrects against. The device's own clock is
	// trusted to measure elapsed time and never to say what time it is, so
	// every response that carries timestamps carries this too.
	ServerNow int64  `json:"serverNow"`
	Database  string `json:"database"`
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := timeout(r, 3*time.Second)
	defer cancel()

	res := healthResponse{
		OK:        true,
		ServerNow: s.now().UnixMilli(),
		Database:  "up",
	}
	// The probe is a real query rather than a ping, because "the pool has a
	// connection" and "the database will answer" are different claims and only
	// the second one is worth reporting. The number it comes back with is not
	// published; reaching for it is the whole point.
	if _, err := s.q.CountUsers(ctx); err != nil {
		s.log.Error("health: database unreachable", "error", err)
		res.OK = false
		res.Database = "down"
		writeJSON(w, http.StatusServiceUnavailable, res)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// noClient stands in for the SPA when the binary was built without one, which
// is the normal state in development — Vite is serving the client itself.
func (s *Server) noClient(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusNotFound, map[string]string{
		"error": "no client is embedded in this binary",
		"hint":  "in development the client is served by Vite on :5174; run `make build` to embed it",
	})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		// The status line is already sent; there is nowhere left to report to.
		return
	}
}

// errorResponse carries a stable machine-readable code, never a sentence.
// Every word of Persian in the product lives in the client's copy.json, and a
// message written here would be a second place for it to live.
type errorResponse struct {
	Error     string `json:"error"`
	ServerNow int64  `json:"serverNow"`
}

func (s *Server) writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, errorResponse{Error: code, ServerNow: s.now().UnixMilli()})
}

// readJSON decodes a request body, refusing anything unreasonably large or
// carrying fields the handler does not know about — a typo in a field name
// should fail loudly rather than be silently ignored.
func readJSON(r *http.Request, into any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 64*1024))
	decoder.DisallowUnknownFields()
	return decoder.Decode(into)
}
