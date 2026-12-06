### Changed

- `atomic snapshots host save --scan-secrets-file` (`scanSecretsFile`) also refuses a listed value that appears in a changed part of the image as lower- or upper-case hex of its UTF-8 bytes, or as base64 or base64url of its UTF-8, UTF-16LE or UTF-16BE bytes, whatever the value's byte offset in the encoded data, as in HTTP Basic authentication, Docker and Kubernetes secrets, or JWTs. The refusal names the form. Base64 text broken across lines, as in PEM or email, isn't matched.
