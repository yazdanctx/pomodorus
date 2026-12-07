package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/yazdanctx/pomodorus/server/internal/httpapi"
)

// codeUsage is printed for a `code` with no address, or with too many.
const codeUsage = `usage: pomodorus code <email>

Mints a login code for the address and prints it, for you to pass on by hand.
Run it inside the running app's container, where the server is listening:

  docker exec pomodorus-app-1 pomodorus code someone@example.com`

// runCode is `pomodorus code <email>`: the operator's way in for somebody whose
// code cannot be mailed.
//
// It asks the running server rather than writing to the database itself,
// because only the running server can mint a code it will accept: codes are
// hashed with a secret that lives in its memory and nowhere else.
func runCode(adminAddr string, args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 {
		fmt.Fprintln(stderr, codeUsage)
		return 2
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	minted, err := fetchCode(ctx, adminAddr, args[0])
	if err != nil {
		fmt.Fprintln(stderr, "pomodorus code:", err)
		return 1
	}
	expires := time.UnixMilli(minted.ExpiresAt)
	fmt.Fprintf(stdout, "%s\n\nfor %s, valid until %s (%s from now), one use\n",
		minted.Code, args[0], expires.UTC().Format("15:04 MST"), time.Until(expires).Round(time.Minute))
	return 0
}

func fetchCode(ctx context.Context, adminAddr, email string) (httpapi.MintedCode, error) {
	body, err := json.Marshal(map[string]string{"email": email})
	if err != nil {
		return httpapi.MintedCode{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+adminAddr+"/code", bytes.NewReader(body))
	if err != nil {
		return httpapi.MintedCode{}, err
	}
	req.Header.Set("Content-Type", "application/json")

	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return httpapi.MintedCode{}, fmt.Errorf("is the server running in this container? %w", err)
	}
	defer res.Body.Close()

	if res.StatusCode != http.StatusOK {
		var failure struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(res.Body).Decode(&failure)
		if failure.Error == "invalid_email" {
			return httpapi.MintedCode{}, fmt.Errorf("%q is not an email address", email)
		}
		return httpapi.MintedCode{}, fmt.Errorf("server answered %s %s", res.Status, failure.Error)
	}

	var minted httpapi.MintedCode
	if err := json.NewDecoder(res.Body).Decode(&minted); err != nil {
		return httpapi.MintedCode{}, fmt.Errorf("read the answer: %w", err)
	}
	return minted, nil
}
