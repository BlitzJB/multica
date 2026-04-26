-- name: UpsertPushSubscription :one
INSERT INTO push_subscription (user_id, endpoint, p256dh, auth, user_agent)
VALUES ($1, $2, $3, $4, sqlc.narg(user_agent))
ON CONFLICT (endpoint) DO UPDATE SET
    user_id      = EXCLUDED.user_id,
    p256dh       = EXCLUDED.p256dh,
    auth         = EXCLUDED.auth,
    user_agent   = EXCLUDED.user_agent,
    last_seen_at = now()
RETURNING *;

-- name: ListPushSubscriptionsByUser :many
SELECT * FROM push_subscription
WHERE user_id = $1
ORDER BY created_at DESC;

-- name: DeletePushSubscriptionByEndpoint :execrows
DELETE FROM push_subscription
WHERE endpoint = $1;

-- name: DeletePushSubscriptionForUserByEndpoint :execrows
DELETE FROM push_subscription
WHERE user_id = $1 AND endpoint = $2;

-- name: TouchPushSubscription :execrows
UPDATE push_subscription
SET last_seen_at = now()
WHERE endpoint = $1;

-- name: ListNotificationPreferencesByUser :many
SELECT * FROM notification_preference
WHERE user_id = $1
ORDER BY event_type;

-- name: GetNotificationPreference :one
SELECT * FROM notification_preference
WHERE user_id = $1 AND event_type = $2;

-- name: UpsertNotificationPreference :one
INSERT INTO notification_preference (user_id, event_type, in_app, push)
VALUES ($1, $2, $3, $4)
ON CONFLICT (user_id, event_type) DO UPDATE SET
    in_app = EXCLUDED.in_app,
    push   = EXCLUDED.push
RETURNING *;
