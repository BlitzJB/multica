CREATE TABLE push_subscription (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    endpoint      TEXT NOT NULL UNIQUE,
    p256dh        TEXT NOT NULL,
    auth          TEXT NOT NULL,
    user_agent    TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_push_subscription_user ON push_subscription(user_id);

CREATE TABLE notification_preference (
    user_id     UUID NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    event_type  TEXT NOT NULL,
    in_app      BOOLEAN NOT NULL DEFAULT true,
    push        BOOLEAN NOT NULL DEFAULT true,
    PRIMARY KEY (user_id, event_type)
);
