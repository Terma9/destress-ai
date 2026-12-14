# Test certificates (not Apple's)

A throwaway certificate chain for the tests of the Apple notification
handling. It has the same shape as the chain Apple signs App Store Server
Notifications with (root P-384 → intermediate P-384 → leaf P-256, ES256
signatures), but it was generated locally with `openssl` and is trusted by
nothing and nobody.

- `root.pem`, `inter.pem`, `leaf.pem`, `leaf.key`: the chain the tests sign
  fixtures with. The tests configure the function to trust this root
  (`APPLE_ROOT_CA_SHA256` in `supabase/functions/.env.mock`).
- `other-root.pem`, `other-leaf.pem`, `other-leaf.key`: a second, unrelated
  chain. A notification signed with it must be refused.

The two `.key` files are test keys, not secrets: they protect nothing. The
real root is "Apple Root CA - G3" from https://www.apple.com/certificateauthority/ ;
no real Apple key or certificate is in this repository.
