#!/usr/bin/env bash
# Regenerates the throwaway test certificates in this folder (see README.md).
# Needs openssl 3. Run from anywhere:  bash scripts/fixtures/apple/make.sh
# Afterwards put the new root fingerprint (printed at the end) into
# APPLE_ROOT_CA_SHA256 in supabase/functions/.env.mock.
#
# The CA keys are thrown away at the end: nothing can be issued under these
# roots again, and the two kinds of leaf key that stay are test keys.
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash on Windows would turn "/CN=…" into a path
out="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"

# Apple marks its certificates with two extensions (object identifiers):
#   1.2.840.113635.100.6.2.1   on the intermediate ("Apple Worldwide Developer Relations")
#   1.2.840.113635.100.6.11.1  on the certificate that signs App Store receipts and notifications
# Source: https://github.com/apple/app-store-server-library-node (jws_verification.ts)
cat > ext.cnf <<'CNF'
[inter]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
1.2.840.113635.100.6.2.1 = DER:0500
[inter_not_a_ca]
basicConstraints = critical,CA:FALSE
1.2.840.113635.100.6.2.1 = DER:0500
[inter_unmarked]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
1.2.840.113635.100.6.11.1 = DER:0500
[leaf_unmarked]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
CNF

ca_key()   { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out "$1.key" 2>/dev/null; }
leaf_key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1.key" 2>/dev/null; }
# (openssl's defaults make a self-signed certificate a CA.)
root()     { ca_key "$1"; openssl req -x509 -new -key "$1.key" -sha384 -days 3650 -subj "/O=Destress AI tests/CN=$2" -addext "keyUsage=critical,keyCertSign,cRLSign" -out "$1.pem"; }
# issue <name> <subject> <issuer> <extension section>
issue()    { openssl req -new -key "$1.key" -subj "/O=Destress AI tests/CN=$2" -out "$1.csr"
             openssl x509 -req -in "$1.csr" -CA "$3.pem" -CAkey "$3.key" -CAcreateserial -sha384 -days 3650 -extfile ext.cnf -extensions "$4" -out "$1.pem" 2>/dev/null; }

# The chain the tests trust: shaped like Apple's.
root root "Test Root CA (not Apple)"
ca_key inter;        issue inter "Test Intermediate" root inter
leaf_key leaf;       issue leaf "Test Signing Certificate" inter leaf

# The same shape under a root nobody trusts.
root other-root "Other Root CA"
ca_key other-inter;  issue other-inter "Other Intermediate" other-root inter
leaf_key other-leaf; issue other-leaf "Other Signing Certificate" other-inter leaf

# Certificates that chain to the trusted root but are not for signing notifications.
leaf_key unmarked-leaf;         issue unmarked-leaf "Some other certificate of the same CA" inter leaf_unmarked
ca_key unmarked-inter;          issue unmarked-inter "An intermediate for another purpose" root inter_unmarked
leaf_key under-unmarked-leaf;   issue under-unmarked-leaf "Signing Certificate under the wrong intermediate" unmarked-inter leaf
ca_key not-a-ca;                issue not-a-ca "A certificate that may not issue certificates" root inter_not_a_ca
leaf_key under-not-a-ca-leaf;   issue under-not-a-ca-leaf "Signing Certificate issued by a non-CA" not-a-ca leaf

rm -f "$out"/*.pem "$out"/*.key
cp root.pem inter.pem leaf.pem leaf.key \
   other-root.pem other-inter.pem other-leaf.pem other-leaf.key \
   unmarked-leaf.pem unmarked-leaf.key \
   unmarked-inter.pem under-unmarked-leaf.pem under-unmarked-leaf.key \
   not-a-ca.pem under-not-a-ca-leaf.pem under-not-a-ca-leaf.key "$out"/
echo "APPLE_ROOT_CA_SHA256=$(openssl x509 -in root.pem -noout -fingerprint -sha256 | cut -d= -f2)"
