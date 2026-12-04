# Local patch on top of the collabo-ws image (pulled from GHCR, built from the
# synapeditorcollabo repo on Node 24). Upstream only clears a disconnected
# collaborator's awareness via a ~30s outdated timeout; collabo-demo-patch.js also
# removes it immediately on socket close.
# The patch does not replace any upstream file. NODE_OPTIONS loads it before the
# server starts and it wraps y-websocket's setupWSConnection, so the same file works
# on any base tag. Only the tag below changes.
#
# 1.0.6-node24.1 is the server line for the released editor 3.4.0 (the CDN build).
# 1.0.9 and later expect the editor's 5s presence heartbeat (3.5.0), and with 3.4.0's
# 25s heartbeat they cut a connected user off when someone else joins. Move to the
# 1.0.2x line when the CDN editor moves to 3.5.0.
FROM ghcr.io/synapeditor/collabo-ws:1.0.6-node24.1
COPY collabo-demo-patch.js /app/collabo-demo-patch.js
ENV NODE_OPTIONS="--require /app/collabo-demo-patch.js"
