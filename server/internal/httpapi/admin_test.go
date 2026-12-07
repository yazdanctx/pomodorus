package httpapi_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/yazdanctx/pomodorus/server/internal/apitest"
	"github.com/yazdanctx/pomodorus/server/internal/auth"
	"github.com/yazdanctx/pomodorus/server/internal/httpapi"
)

func TestAnOperatorMintedCodeSignsSomebodyIn(t *testing.T) {
	h := apitest.New(t)

	code := h.MintCode(address)
	if len(code) != auth.CodeDigits {
		t.Fatalf("code %q is %d digits, want %d", code, len(code), auth.CodeDigits)
	}
	if _, sent := h.Mail.Last(); sent {
		t.Error("minting a code by hand sent mail")
	}

	verify(h.Client, address, code).ExpectStatus(http.StatusOK)
	h.GET("/api/me").ExpectStatus(http.StatusOK)
	if got := countUsers(t, h); got != 1 {
		t.Errorf("signing in by hand made %d accounts, want 1", got)
	}
}

func TestAnOperatorMintedCodeIsSingleUse(t *testing.T) {
	h := apitest.New(t)

	code := h.MintCode(address)
	verify(h.NewClient(), address, code).ExpectStatus(http.StatusOK)
	verify(h.NewClient(), address, code).ExpectError(http.StatusUnauthorized, "bad_code")
}

func TestAnOperatorMintedCodeIsBoundToItsAddress(t *testing.T) {
	h := apitest.New(t)

	code := h.MintCode(address)
	verify(h.Client, "someone-else@example.com", code).ExpectError(http.StatusUnauthorized, "bad_code")
}

func TestAnOperatorMintedCodeOutlivesAMailedOne(t *testing.T) {
	h := apitest.New(t)

	code := h.MintCode(address)
	// Long past a mailed code's life: the hand-off goes through a person.
	h.Clock.Advance(auth.ManualCodeTTL - time.Minute)
	verify(h.Client, address, code).ExpectStatus(http.StatusOK)
}

func TestAnOperatorMintedCodeStillExpires(t *testing.T) {
	h := apitest.New(t)

	code := h.MintCode(address)
	h.Clock.Advance(auth.ManualCodeTTL)
	verify(h.Client, address, code).ExpectError(http.StatusUnauthorized, "bad_code")
}

func TestMintingAgainSupersedesTheLastCode(t *testing.T) {
	h := apitest.New(t)

	first := h.MintCode(address)
	second := h.MintCode(address)
	if first == second {
		t.Skip("the two codes collided, one in a million")
	}
	verify(h.NewClient(), address, first).ExpectError(http.StatusUnauthorized, "bad_code")
	verify(h.NewClient(), address, second).ExpectStatus(http.StatusOK)
}

func TestAnOperatorMintedCodeStillDiesAfterTooManyGuesses(t *testing.T) {
	h := apitest.New(t)

	code := h.MintCode(address)
	wrong := "000000"
	if code == wrong {
		wrong = "111111"
	}
	for range auth.MaxAttempts {
		verify(h.Client, address, wrong).ExpectError(http.StatusUnauthorized, "bad_code")
	}
	verify(h.Client, address, code).ExpectError(http.StatusUnauthorized, "bad_code")
}

func TestTheOperatorIsToldWhenAnAddressIsNotOne(t *testing.T) {
	h := apitest.New(t)

	rec := h.Operator("not an address")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	var failure struct{ Error string }
	if err := json.Unmarshal(rec.Body.Bytes(), &failure); err != nil || failure.Error != "invalid_email" {
		t.Errorf("body = %s, want invalid_email", rec.Body)
	}
}

func TestTheOperatorAnswersWithTheExpiry(t *testing.T) {
	h := apitest.New(t)

	rec := h.Operator(address)
	var minted httpapi.MintedCode
	if err := json.Unmarshal(rec.Body.Bytes(), &minted); err != nil {
		t.Fatal(err)
	}
	if want := apitest.Origin.Add(auth.ManualCodeTTL).UnixMilli(); minted.ExpiresAt != want {
		t.Errorf("expiresAt = %d, want %d", minted.ExpiresAt, want)
	}
}

func TestTheOperatorIsNotOnThePublicServer(t *testing.T) {
	h := apitest.New(t)

	// Whatever the public mux answers an unknown path with — the app shell,
	// when there is one — no code may come to exist.
	h.POST("/code", map[string]string{"email": address})
	if got := countCodes(t, h); got != 0 {
		t.Errorf("the public server minted %d codes", got)
	}
}

func TestWithMailOffAskingForACodeSendsAndMintsNothing(t *testing.T) {
	h := apitest.New(t, apitest.ManualCodes())

	// The same answer as ever, so the login screen moves on to the code step
	// and waits for the code the operator hands over.
	requestCode(h.Client, address).ExpectStatus(http.StatusOK)

	if _, sent := h.Mail.Last(); sent {
		t.Error("mail was sent with mail turned off")
	}
	if got := countCodes(t, h); got != 0 {
		t.Errorf("%d codes were minted that nobody can read", got)
	}
}

func TestWithMailOffAskingAgainDoesNotKillTheHandedOverCode(t *testing.T) {
	h := apitest.New(t, apitest.ManualCodes())

	requestCode(h.Client, address).ExpectStatus(http.StatusOK)
	code := h.MintCode(address)
	// Impatient while the operator replies.
	requestCode(h.Client, address).ExpectStatus(http.StatusOK)

	verify(h.Client, address, code).ExpectStatus(http.StatusOK)
}

func TestWithMailOffABadAddressIsStillRefused(t *testing.T) {
	h := apitest.New(t, apitest.ManualCodes())

	requestCode(h.Client, "not an address").ExpectError(http.StatusBadRequest, "invalid_email")
}

func countCodes(t *testing.T, h *apitest.Harness) int {
	t.Helper()
	var n int
	if err := h.DB.QueryRow(t.Context(), "SELECT count(*) FROM login_codes").Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
