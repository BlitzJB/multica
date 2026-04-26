// vapid-keygen prints a fresh VAPID keypair to stdout, formatted as env vars
// so it can be piped straight into a .env file:
//
//	go run ./cmd/vapid-keygen >> .env
//
// Rotating these keys invalidates every existing push_subscription row, so
// treat them as long-lived and back them up alongside other server secrets.
package main

import (
	"fmt"
	"os"

	wp "github.com/SherClockHolmes/webpush-go"
)

func main() {
	priv, pub, err := wp.GenerateVAPIDKeys()
	if err != nil {
		fmt.Fprintln(os.Stderr, "failed to generate VAPID keys:", err)
		os.Exit(1)
	}
	fmt.Printf("VAPID_PUBLIC_KEY=%s\n", pub)
	fmt.Printf("VAPID_PRIVATE_KEY=%s\n", priv)
	fmt.Println("VAPID_SUBJECT=mailto:admin@example.com")
}
