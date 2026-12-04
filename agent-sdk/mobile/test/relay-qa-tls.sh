#!/usr/bin/env bash
set -euo pipefail
target="${1:?Pass a temporary TLS output directory}"
umask 077
mkdir -p "$target/res/raw"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=OwO Android QA Root' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$target/ca.key" -out "$target/res/raw/owo_qa_ca.pem"
openssl req -newkey rsa:2048 -nodes -subj '/CN=OwO HTTPS relay QA' \
  -keyout "$target/service.key" -out "$target/service.csr"
cat > "$target/leaf.ext" <<'CERT'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:127.0.0.1,IP:10.0.2.2,IP:192.0.2.1,DNS:owo.dafeiyu.homes
CERT
openssl x509 -req -in "$target/service.csr" -CA "$target/res/raw/owo_qa_ca.pem" \
  -CAkey "$target/ca.key" -CAserial "$target/issuer.srl" -CAcreateserial -days 2 -extfile "$target/leaf.ext" -out "$target/service.pem"
