package handler

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// PushEventTypes is the canonical list of event types that drive push
// notifications, matching the inbox-item types emitted by the notification
// listener. The settings UI renders one row per entry. Defaults for which
// types are push-on out of the box live in defaultPushPreference below.
var PushEventTypes = []string{
	"mentioned",
	"issue_assigned",
	"unassigned",
	"assignee_changed",
	"status_changed",
	"priority_changed",
	"due_date_changed",
	"new_comment",
	"reaction_added",
	"task_failed",
}

// defaultPushPreference returns the default push value for an event type when
// no row exists in notification_preference. We default high-signal events on
// (mentions, assignments, your own task failing) and the noisier ones off.
func defaultPushPreference(eventType string) bool {
	switch eventType {
	case "mentioned", "issue_assigned", "task_failed":
		return true
	default:
		return false
	}
}

// pushSubscriptionRequest is the JSON the frontend sends — its shape mirrors
// the browser's PushSubscription.toJSON() output so the client can pass it
// through unchanged.
type pushSubscriptionRequest struct {
	Endpoint string `json:"endpoint"`
	Keys     struct {
		P256dh string `json:"p256dh"`
		Auth   string `json:"auth"`
	} `json:"keys"`
}

type vapidPublicKeyResponse struct {
	PublicKey string `json:"publicKey"`
}

// GetVAPIDPublicKey is mounted as a public route — the frontend needs the key
// before the user is signed in to register the SW push subscription. Empty
// string means push is not configured on this deployment.
func (h *Handler) GetVAPIDPublicKey(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, vapidPublicKeyResponse{PublicKey: h.WebPush.PublicKey()})
}

func (h *Handler) CreatePushSubscription(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 8*1024)
	var req pushSubscriptionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Endpoint == "" || req.Keys.P256dh == "" || req.Keys.Auth == "" {
		writeError(w, http.StatusBadRequest, "endpoint, keys.p256dh and keys.auth are required")
		return
	}

	ua := strToText(strings.TrimSpace(r.UserAgent()))

	if _, err := h.Queries.UpsertPushSubscription(r.Context(), db.UpsertPushSubscriptionParams{
		UserID:    parseUUID(userID),
		Endpoint:  req.Endpoint,
		P256dh:    req.Keys.P256dh,
		Auth:      req.Keys.Auth,
		UserAgent: ua,
	}); err != nil {
		slog.Error("upsert push subscription failed", "user_id", userID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to save subscription")
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) DeletePushSubscription(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4*1024)
	var req struct {
		Endpoint string `json:"endpoint"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Endpoint == "" {
		writeError(w, http.StatusBadRequest, "endpoint is required")
		return
	}
	if _, err := h.Queries.DeletePushSubscriptionForUserByEndpoint(r.Context(), db.DeletePushSubscriptionForUserByEndpointParams{
		UserID:   parseUUID(userID),
		Endpoint: req.Endpoint,
	}); err != nil {
		slog.Error("delete push subscription failed", "user_id", userID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to delete subscription")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type notificationPreferenceItem struct {
	EventType string `json:"event_type"`
	InApp     bool   `json:"in_app"`
	Push      bool   `json:"push"`
}

// ListNotificationPreferences returns one entry per known event type. Rows
// not yet in the table are returned with `defaultPushPreference()` defaults
// so the UI can render the full grid in a single request.
func (h *Handler) ListNotificationPreferences(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	rows, err := h.Queries.ListNotificationPreferencesByUser(r.Context(), parseUUID(userID))
	if err != nil {
		slog.Error("list notification preferences failed", "user_id", userID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load preferences")
		return
	}
	saved := make(map[string]db.NotificationPreference, len(rows))
	for _, row := range rows {
		saved[row.EventType] = row
	}

	out := make([]notificationPreferenceItem, 0, len(PushEventTypes))
	for _, et := range PushEventTypes {
		if row, ok := saved[et]; ok {
			out = append(out, notificationPreferenceItem{EventType: et, InApp: row.InApp, Push: row.Push})
			continue
		}
		out = append(out, notificationPreferenceItem{
			EventType: et,
			InApp:     true,
			Push:      defaultPushPreference(et),
		})
	}
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) PatchNotificationPreference(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4*1024)
	var req struct {
		EventType string `json:"event_type"`
		InApp     *bool  `json:"in_app,omitempty"`
		Push      *bool  `json:"push,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if !isKnownPushEventType(req.EventType) {
		writeError(w, http.StatusBadRequest, "unknown event_type")
		return
	}

	// Patch semantics: missing fields preserve the current value (or the
	// default if nothing is stored yet).
	inApp := true
	push := defaultPushPreference(req.EventType)
	existing, err := h.Queries.GetNotificationPreference(r.Context(), db.GetNotificationPreferenceParams{
		UserID:    parseUUID(userID),
		EventType: req.EventType,
	})
	if err == nil {
		inApp = existing.InApp
		push = existing.Push
	} else if !errors.Is(err, pgx.ErrNoRows) {
		slog.Error("get notification preference failed", "user_id", userID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load preference")
		return
	}

	if req.InApp != nil {
		inApp = *req.InApp
	}
	if req.Push != nil {
		push = *req.Push
	}

	row, err := h.Queries.UpsertNotificationPreference(r.Context(), db.UpsertNotificationPreferenceParams{
		UserID:    parseUUID(userID),
		EventType: req.EventType,
		InApp:     inApp,
		Push:      push,
	})
	if err != nil {
		slog.Error("upsert notification preference failed", "user_id", userID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to save preference")
		return
	}
	writeJSON(w, http.StatusOK, notificationPreferenceItem{
		EventType: row.EventType,
		InApp:     row.InApp,
		Push:      row.Push,
	})
}

func isKnownPushEventType(s string) bool {
	for _, et := range PushEventTypes {
		if et == s {
			return true
		}
	}
	return false
}
