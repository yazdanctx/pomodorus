// Command server is the whole backend: the JSON API, the WebSocket hub, and
// the embedded React client, in one binary.
//
// With no arguments it serves. `pomodorus code <email>` instead asks the
// running server for a login code — see admin.go.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/yazdanctx/pomodorus/server/internal/clock"
	"github.com/yazdanctx/pomodorus/server/internal/config"
	"github.com/yazdanctx/pomodorus/server/internal/httpapi"
	"github.com/yazdanctx/pomodorus/server/internal/mail"
	"github.com/yazdanctx/pomodorus/server/internal/store"
)

func main() {
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	if len(os.Args) > 1 {
		os.Exit(command(os.Args[1], os.Args[2:]))
	}

	if err := run(log); err != nil {
		log.Error("fatal", "error", err)
		os.Exit(1)
	}
}

// command runs one of the operator's subcommands and returns the exit status.
func command(name string, args []string) int {
	if name != "code" {
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s\n", name, codeUsage)
		return 2
	}
	// The same environment the server booted with, so the address asked is the
	// one it is listening on. Only that address is wanted, but a config that
	// would refuse to boot is worth hearing about here too.
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintln(os.Stderr, "pomodorus code:", err)
		return 1
	}
	return runCode(cfg.AdminAddr, args, os.Stdout, os.Stderr)
}

func run(log *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}

	// Cancelled on SIGINT/SIGTERM, which is what starts the shutdown below.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	db, err := store.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer db.Close()
	log.Info("database ready, schema up to date")

	api := httpapi.New(httpapi.Deps{
		Config: cfg,
		DB:     db,
		Log:    log,
		Clock:  clock.System(),
		Mailer: mail.NewSMTP(mail.SMTPConfig(cfg.SMTP)),
	})
	// The one thing this process does at boot besides listening: rebuild the
	// pending push notifications from a single query. Nothing was lost with
	// the old process — session state is derived from rows and now(), always —
	// so a failure here costs notifications rather than the timer, and is
	// logged rather than fatal.
	if err := api.Start(ctx); err != nil {
		log.Error("push: could not rebuild pending bells", "error", err)
	}
	defer api.Close()

	// The deadlines are httpapi's, so the test harness listens in the same
	// shape this does. See the constants for why there is a ReadTimeout and no
	// WriteTimeout.
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           api,
		ReadHeaderTimeout: httpapi.ReadHeaderTimeout,
		ReadTimeout:       httpapi.ReadTimeout,
		IdleTimeout:       httpapi.IdleTimeout,
	}

	// The operator's listener, on loopback alone — config refuses anything
	// else. Its deadlines are short because its only caller is a command that
	// is waiting for one answer.
	admin := &http.Server{
		Addr:              cfg.AdminAddr,
		Handler:           api.Admin(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
	}

	errs := make(chan error, 2)
	go func() {
		log.Info("operator listening", "addr", cfg.AdminAddr, "loginCodes", cfg.LoginCodes)
		if err := admin.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errs <- fmt.Errorf("operator listener: %w", err)
		}
	}()
	go func() {
		log.Info("listening",
			"addr", cfg.Addr, "env", cfg.Env,
			"fastSessions", cfg.FastSessions, "push", cfg.VAPID.Configured())
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errs <- err
		}
	}()

	select {
	case err := <-errs:
		return err
	case <-ctx.Done():
		log.Info("shutting down")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_ = admin.Shutdown(shutdownCtx)
	return srv.Shutdown(shutdownCtx)
}
