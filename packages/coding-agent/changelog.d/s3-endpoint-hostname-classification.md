### Fixed

- S3 snapshot endpoints are now classified from their parsed URL hostname (`amazonaws.com`, `*.amazonaws.com`, `amazonaws.com.cn`, and `*.amazonaws.com.cn`) instead of a substring match. Endpoints whose path, query, user info, or lookalike hostname merely contains `amazonaws.com` now default to path-style addressing and omit the AWS `x-amz-server-side-encryption: AES256` header, while uppercase AWS S3 endpoints classify as AWS as expected.
