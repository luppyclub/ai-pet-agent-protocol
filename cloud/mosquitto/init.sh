#!/bin/sh
set -eu

CERTS_DIR=/certs
SECRETS_DIR=/secrets
MOSQ_DATA_DIR=/mosquitto/data

mkdir -p "$CERTS_DIR" "$SECRETS_DIR" "$MOSQ_DATA_DIR"

# Generate a local CA and TLS 1.2+ broker certificate on first run only.
if [ ! -f "$CERTS_DIR/ca.crt" ] || [ ! -f "$CERTS_DIR/ca.key" ]; then
  openssl ecparam -name prime256v1 -genkey -noout -out "$CERTS_DIR/ca.key"
  openssl req -x509 -new -nodes -key "$CERTS_DIR/ca.key" -sha256 -days 3650 \
    -subj "/CN=AIPAP Local CA" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -out "$CERTS_DIR/ca.crt"
fi

# Devices verify the broker certificate, so it must name the address they connect to.
# AIPAP_BROKER_SAN adds names, for example "IP:192.168.1.10". A new value issues a new
# broker certificate from the same CA; restart Mosquitto to load it.
SAN="DNS:mosquitto,DNS:localhost,IP:127.0.0.1${AIPAP_BROKER_SAN:+,$AIPAP_BROKER_SAN}"

if [ ! -f "$CERTS_DIR/server.crt" ] || [ ! -f "$CERTS_DIR/server.key" ] ||
  [ "$(cat "$CERTS_DIR/server.san" 2>/dev/null)" != "$SAN" ]; then
  openssl ecparam -name prime256v1 -genkey -noout -out "$CERTS_DIR/server.key"
  cat > /tmp/mosquitto-ext.cnf <<EOF
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$SAN
EOF
  openssl req -new -key "$CERTS_DIR/server.key" -subj "/CN=mosquitto" -out /tmp/mosquitto.csr
  openssl x509 -req -in /tmp/mosquitto.csr -CA "$CERTS_DIR/ca.crt" -CAkey "$CERTS_DIR/ca.key" \
    -CAcreateserial -out "$CERTS_DIR/server.crt" -days 825 -sha256 -extfile /tmp/mosquitto-ext.cnf
  rm -f /tmp/mosquitto.csr /tmp/mosquitto-ext.cnf "$CERTS_DIR/ca.srl"
  printf '%s' "$SAN" > "$CERTS_DIR/server.san"
fi

# Generate random credentials on first run. No default passwords exist anywhere.
if [ ! -f "$SECRETS_DIR/broker-password" ]; then
  if [ -n "${AIPAP_BROKER_PASSWORD:-}" ]; then
    printf '%s' "$AIPAP_BROKER_PASSWORD" > "$SECRETS_DIR/broker-password"
  else
    openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' > "$SECRETS_DIR/broker-password"
  fi
fi

if [ ! -f "$SECRETS_DIR/owner-token" ]; then
  if [ -n "${AIPAP_OWNER_TOKEN:-}" ]; then
    printf '%s' "$AIPAP_OWNER_TOKEN" > "$SECRETS_DIR/owner-token"
  else
    openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' > "$SECRETS_DIR/owner-token"
  fi
fi

# Initialize Mosquitto Dynamic Security store with the gateway admin account.
if [ ! -f "$MOSQ_DATA_DIR/dynamic-security.json" ]; then
  BROKER_PW=$(cat "$SECRETS_DIR/broker-password")
  mosquitto_ctrl dynsec init "$MOSQ_DATA_DIR/dynamic-security.json" gateway "$BROKER_PW" >/dev/null
  unset BROKER_PW
fi

# Permissions: Mosquitto runs as uid/gid 1883; Node gateway/simulator run as uid/gid 1000.
chmod 600 "$CERTS_DIR/ca.key"
chmod 644 "$CERTS_DIR/ca.crt" "$CERTS_DIR/server.crt"
chown 1883:1883 "$CERTS_DIR/server.key"
chmod 640 "$CERTS_DIR/server.key"
chown -R 1883:1883 "$MOSQ_DATA_DIR"
chmod 600 "$MOSQ_DATA_DIR/dynamic-security.json"
chown 1000:1000 "$SECRETS_DIR/broker-password" "$SECRETS_DIR/owner-token"
chmod 600 "$SECRETS_DIR/broker-password" "$SECRETS_DIR/owner-token"

echo "AIPAP initialization complete (secrets written to private volumes; not logged)."
