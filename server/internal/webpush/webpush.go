// Package webpush wraps the SherClockHolmes/webpush-go library with the
// project's config + DB-pruning conventions. The Service is constructed once
// at startup; if VAPID keys are not configured it is in a disabled state
// (Enabled() returns false) and Send is a no-op. This keeps the rest of the
// app push-aware without forcing self-hosters to provision keys.
package webpush

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"time"

	wp "github.com/SherClockHolmes/webpush-go"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type Config struct {
	PublicKey  string
	PrivateKey string
	Subject    string
}

func ConfigFromEnv() Config {
	return Config{
		PublicKey:  os.Getenv("VAPID_PUBLIC_KEY"),
		PrivateKey: os.Getenv("VAPID_PRIVATE_KEY"),
		Subject:    os.Getenv("VAPID_SUBJECT"),
	}
}

type Service struct {
	cfg     Config
	queries *db.Queries
	client  *http.Client
}

func New(cfg Config, queries *db.Queries) *Service {
	return &Service{
		cfg:     cfg,
		queries: queries,
		client:  &http.Client{Timeout: 10 * time.Second},
	}
}

// Enabled reports whether the service is fully configured and able to send.
func (s *Service) Enabled() bool {
	if s == nil {
		return false
	}
	return s.cfg.PublicKey != "" && s.cfg.PrivateKey != "" && s.cfg.Subject != ""
}

// PublicKey returns the configured VAPID public key (base64url uncompressed)
// for the frontend, or empty string if push is not configured.
func (s *Service) PublicKey() string {
	if s == nil {
		return ""
	}
	return s.cfg.PublicKey
}

// Payload is the JSON body that the service worker's `push` listener expects.
// Keep this small — Safari caps payloads at ~2 KiB after encryption.
type Payload struct {
	Title string `json:"title"`
	Body  string `json:"body,omitempty"`
	URL   string `json:"url,omitempty"`
	Tag   string `json:"tag,omitempty"`
	Icon  string `json:"icon,omitempty"`
}

// Send delivers payload to one subscription. Returns nil on a 2xx push-gateway
// response. On 404/410 it deletes the subscription row and returns nil — the
// caller doesn't need to special-case stale endpoints.
func (s *Service) Send(ctx context.Context, sub db.PushSubscription, payload Payload) error {
	if !s.Enabled() {
		return nil
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	wpSub := &wp.Subscription{
		Endpoint: sub.Endpoint,
		Keys: wp.Keys{
			P256dh: sub.P256dh,
			Auth:   sub.Auth,
		},
	}

	resp, err := wp.SendNotificationWithContext(ctx, body, wpSub, &wp.Options{
		HTTPClient:      s.client,
		Subscriber:      s.cfg.Subject,
		VAPIDPublicKey:  s.cfg.PublicKey,
		VAPIDPrivateKey: s.cfg.PrivateKey,
		TTL:             86400,
		Urgency:         wp.UrgencyNormal,
	})
	if err != nil {
		return err
	}
	defer func() {
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}()

	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone {
		if _, dErr := s.queries.DeletePushSubscriptionByEndpoint(ctx, sub.Endpoint); dErr != nil {
			slog.Warn("failed to prune stale push subscription", "endpoint_hash", endpointHash(sub.Endpoint), "error", dErr)
		}
		return nil
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	return errors.New("push gateway responded with status " + resp.Status)
}

// endpointHash redacts the endpoint URL for log lines — endpoints contain
// per-device tokens we don't want to leak to operators.
func endpointHash(endpoint string) string {
	if len(endpoint) < 16 {
		return "(short)"
	}
	return endpoint[:8] + "..." + endpoint[len(endpoint)-8:]
}
