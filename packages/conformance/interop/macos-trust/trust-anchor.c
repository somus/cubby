// A DYLD_INSERT_LIBRARIES shim for macOS clients whose TLS stack trusts only the keychain, such
// as aerc (Go's crypto/x509 asks Security.framework and ignores SSL_CERT_FILE on macOS). It
// interposes SecTrustEvaluateWithError and pins the evaluation to the one CA named by
// CUBBY_TRUST_ANCHOR_DER (a DER certificate), with SecTrustSetAnchorCertificatesOnly, so the
// client trusts the harness CA and nothing else. Nothing is added to any keychain. If the anchor
// cannot be loaded, the process aborts instead of falling back to the system's trust. Once loaded
// it removes both variables from the environment, so the client's children are unaffected.
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <stdio.h>
#include <stdlib.h>

static CFArrayRef anchors;

static void fail(const char *message) {
  fprintf(stderr, "cubby trust-anchor: %s\n", message);
  abort();
}

__attribute__((constructor)) static void load_anchor(void) {
  const char *path = getenv("CUBBY_TRUST_ANCHOR_DER");
  if (path == NULL || path[0] == '\0') {
    fail("CUBBY_TRUST_ANCHOR_DER is not set");
  }
  FILE *file = fopen(path, "rb");
  if (file == NULL) {
    fail("cannot open CUBBY_TRUST_ANCHOR_DER");
  }
  unsigned char buffer[16384];
  size_t length = fread(buffer, 1, sizeof buffer, file);
  fclose(file);
  if (length == 0 || length == sizeof buffer) {
    fail("CUBBY_TRUST_ANCHOR_DER is empty or too large");
  }
  CFDataRef data = CFDataCreate(NULL, buffer, (CFIndex)length);
  SecCertificateRef certificate = SecCertificateCreateWithData(NULL, data);
  CFRelease(data);
  if (certificate == NULL) {
    fail("CUBBY_TRUST_ANCHOR_DER is not a DER certificate");
  }
  const void *values[] = {certificate};
  anchors = CFArrayCreate(NULL, values, 1, &kCFTypeArrayCallBacks);
  CFRelease(certificate);
  // Only this process is pinned: the client's children (its shell, filters, pager) must neither
  // load the library nor inherit the anchor. unsetenv edits the process's initial environment
  // block in place, which is also what the Go runtime copies its environment from. The aerc run's
  // viewer filter records both variables, and a read check fails if either reaches it.
  unsetenv("DYLD_INSERT_LIBRARIES");
  unsetenv("CUBBY_TRUST_ANCHOR_DER");
}

static bool pinned_evaluate(SecTrustRef trust, CFErrorRef *error) {
  OSStatus status = SecTrustSetAnchorCertificates(trust, anchors);
  if (status == errSecSuccess) {
    status = SecTrustSetAnchorCertificatesOnly(trust, true);
  }
  if (status != errSecSuccess) {
    // Fail closed, with the error a failed evaluation carries: callers (Go's crypto/x509) read it.
    if (error != NULL) {
      *error = CFErrorCreate(NULL, kCFErrorDomainOSStatus, status, NULL);
    }
    return false;
  }
  return SecTrustEvaluateWithError(trust, error);
}

__attribute__((used)) static const struct {
  const void *replacement;
  const void *replacee;
} interposers[] __attribute__((section("__DATA,__interpose"))) = {
    {(const void *)pinned_evaluate, (const void *)SecTrustEvaluateWithError},
};
