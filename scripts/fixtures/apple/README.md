# Test certificates (not Apple's)

A throwaway certificate chain for the tests of the Apple notification
handling. It has the same shape as the chain Apple signs App Store Server
Notifications with (root P-384 → intermediate P-384 → leaf P-256, ES256
signatures, Apple's two purpose markers as extensions), but it was generated
locally with `openssl` (`make.sh` in this folder) and is trusted by nothing
and nobody. The keys of the test CAs were deleted when the chain was made.

- `root.pem`, `inter.pem`, `leaf.pem`, `leaf.key`: the chain the tests sign
  fixtures with. The tests configure the function to trust this root
  (`APPLE_ROOT_CA_SHA256` in `supabase/functions/.env.mock`).
- `other-root.pem`, `other-inter.pem`, `other-leaf.pem`, `other-leaf.key`: a
  second, unrelated chain of the same shape. A notification signed with it
  must be refused.
- Certificates that do chain to the trusted root but must be refused anyway:
  `unmarked-leaf` (a certificate of the same CA without the marker for App
  Store signing), `under-unmarked-leaf` + `unmarked-inter.pem` (the right kind
  of signing certificate under an intermediate without its marker), and
  `under-not-a-ca-leaf` + `not-a-ca.pem` (issued by a certificate that may
  not issue certificates).

The `.key` files are test keys, not secrets: they protect nothing. The
real root is "Apple Root CA - G3" from https://www.apple.com/certificateauthority/ ;
no real Apple key or certificate is in this repository.
