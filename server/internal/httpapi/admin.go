package httpapi

import (
	"errors"
	"net/http"
	"time"

	"github.com/yazdanctx/pomodorus/server/internal/auth"
)

// Admin is the operator's handler, served on its own loopback-only listener
// (see config.AdminAddr) and never on the public mux. Nothing here asks who
// is calling: being able to reach it at all means being on this machine, or
// inside this container, which is already more access than any of it grants.
//
// It is reached through the binary itself — `pomodorus code <email>` — so
// there is no curl to remember and nothing to install in the image.
func (s *Server) Admin() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /code", s.mintCode)
	return mux
}

type mintCodeRequest struct {
	Email string `json:"email"`
}

// MintedCode is what the operator's command prints.
type MintedCode struct {
	Code      string `json:"code"`
	ExpiresAt int64  `json:"expiresAt"`
}

func (s *Server) mintCode(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := timeout(r, 10*time.Second)
	defer cancel()

	var body mintCodeRequest
	if err := readJSON(r, &body); err != nil {
		s.writeError(w, http.StatusBadRequest, "malformed_request")
		return
	}

	code, expires, err := s.auth.MintCode(ctx, body.Email)
	switch {
	case err == nil:
	case errors.Is(err, auth.ErrInvalidEmail):
		s.writeError(w, http.StatusBadRequest, "invalid_email")
		return
	default:
		s.log.Error("mint code", "error", err)
		s.writeError(w, http.StatusInternalServerError, "server_error")
		return
	}

	// The address and never the code: a log line is not where a credential
	// should live, even one that dies in an hour.
	s.log.Info("login code minted by the operator", "email", body.Email)
	writeJSON(w, http.StatusOK, MintedCode{Code: code, ExpiresAt: expires.UnixMilli()})
}
