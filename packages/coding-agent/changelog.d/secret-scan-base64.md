### Changed

- `atomic snapshots host save --scan-secrets-file` (`scanSecretsFile`) also refuses a listed value that appears base64- or base64url-encoded in a changed part of the image, whatever the value's byte offset in the encoded data, as in HTTP Basic authentication, Docker and Kubernetes secrets, or JWTs. The refusal names the encoding. Base64 text broken across lines, as in PEM or email, isn't matched.
